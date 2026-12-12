import fs from 'node:fs';
import path from 'node:path';
import { parse } from 'csv-parse/sync';
import { supabase } from './supabase.js';

const ROOT = path.resolve(process.cwd(), '..');
const DATA_DIR = path.join(ROOT, 'data');
const SUB_DIR = path.join(ROOT, 'submission');
const WEB_JSON = path.join(ROOT, 'ml', 'export_web.json');

type Row = Record<string, string>;

function readCsv(filePath: string): Row[] {
  const raw = fs.readFileSync(filePath, 'utf-8');
  return parse(raw, {
    columns: true,
    skip_empty_lines: true,
    bom: true,
    trim: true,
  }) as Row[];
}

function pick(row: Row, aliases: string[], fallback = ''): string {
  const keys = Object.keys(row);
  for (const alias of aliases) {
    if (alias in row && row[alias] !== undefined) return row[alias];
    const found = keys.find((k) => k.toLowerCase() === alias.toLowerCase());
    if (found && row[found] !== undefined) return row[found];
  }
  return fallback;
}

function toNum(v: string, fallback = 0): number {
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}

function toBool(v: string): boolean {
  return ['1', 'true', 'yes', 'ka', 'да'].includes(v.trim().toLowerCase());
}

async function runInBatches<T>(
  table: string,
  rows: T[],
  mode: 'upsert' | 'insert',
  batchSize = 1000,
  concurrency = 4
): Promise<void> {
  const chunks: T[][] = [];
  for (let i = 0; i < rows.length; i += batchSize) {
    chunks.push(rows.slice(i, i + batchSize));
  }

  let done = 0;
  for (let i = 0; i < chunks.length; i += concurrency) {
    const slice = chunks.slice(i, i + concurrency);
    await Promise.all(
      slice.map(async (chunk) => {
        const query =
          mode === 'upsert'
            ? supabase.from(table).upsert(chunk as never)
            : supabase.from(table).insert(chunk as never);
        const { error } = await query;
        if (error) {
          throw new Error(`Ошибка записи в ${table}: ${error.message}`);
        }
        done += chunk.length;
      })
    );
    process.stdout.write(`\r  ${table}: ${done.toLocaleString('ru-RU')} / ${rows.length.toLocaleString('ru-RU')}`);
  }
  console.log(' — OK');
}

async function main() {
  const t0 = Date.now();
  console.log(`Корень проекта: ${ROOT}`);

  const webJson = JSON.parse(fs.readFileSync(WEB_JSON, 'utf-8'));
  const returnsByRep: Record<string, number> = webJson.clean_stats?.returns_by_rep ?? {};

  // 1. reps
  const repsRaw = readCsv(path.join(DATA_DIR, 'reps.csv'));
  const repsRows = repsRaw.map((r) => {
    const repId = pick(r, ['rep_id', 'id']);
    return {
      rep_id: repId,
      rep_name: pick(r, ['rep_name', 'name'], repId),
      supervisor_id: pick(r, ['supervisor_id', 'sv_id', 'supervisor'], 'SV1'),
      returns_count: Number(returnsByRep[repId] ?? 0),
    };
  });
  await runInBatches('reps', repsRows, 'upsert', 500, 1);

  // 2. skus
  const skusRaw = readCsv(path.join(DATA_DIR, 'skus.csv'));
  const skusRows = skusRaw.map((r) => {
    const skuId = pick(r, ['sku_id', 'id']);
    return {
      sku_id: skuId,
      name: pick(r, ['name', 'sku_name', 'title'], skuId),
      sku_group: pick(r, ['sku_group', 'group', 'category', 'group_name']),
      price_kzt: toNum(pick(r, ['price_kzt', 'price'])),
      weight_kg: toNum(pick(r, ['weight_kg', 'weight', 'unit_weight_kg'])),
      min_pack: Math.max(1, Math.round(toNum(pick(r, ['min_pack', 'pack_size', 'moq'], '1'), 1))),
    };
  });
  await runInBatches('skus', skusRows, 'upsert', 500, 1);

  // 3. outlets (merge с outlets_enrichment из export_web.json)
  const enrichMap = new Map<string, any>();
  for (const item of webJson.outlets_enrichment ?? []) {
    enrichMap.set(item.outlet_id, item);
  }
  const outletsRaw = readCsv(path.join(DATA_DIR, 'outlets.csv'));
  const outletsRows = outletsRaw.map((r) => {
    const oid = pick(r, ['outlet_id', 'id']);
    const enr = enrichMap.get(oid) ?? {};
    const areaStr = pick(r, ['area_m2', 'area', 'sqm']);
    const chkStr = pick(r, ['checkouts', 'kassa', 'pos_count']);
    const openedStr = pick(r, ['opened_at', 'open_date', 'created_at']);
    return {
      outlet_id: oid,
      rep_id: pick(r, ['rep_id', 'sales_rep_id']),
      type: pick(r, ['type', 'outlet_type', 'channel'], 'unknown'),
      area_m2: areaStr ? toNum(areaStr) : null,
      checkouts: chkStr ? Math.round(toNum(chkStr)) : null,
      district: pick(r, ['district', 'region', 'raion'], 'unknown'),
      locality: pick(r, ['locality', 'settlement', 'city_type'], 'unknown'),
      is_key_account: toBool(pick(r, ['is_key_account', 'is_ka', 'ka', 'key_account'], 'false')),
      opened_at: openedStr || null,
      monthly_revenue_kzt: Number(enr.monthly_revenue_kzt ?? 0),
      n_orders_total: Number(enr.n_orders_total ?? 0),
      n_active_skus: Number(enr.n_active_skus ?? 0),
      calibration_weight: Number(enr.calibration_weight ?? 0),
      basket_shares: enr.basket_shares ?? {},
      similar_outlets: enr.similar_outlets ?? [],
    };
  });
  await runInBatches('outlets', outletsRows, 'upsert', 500, 3);

  // 4. plan_items (очищаем старую версию плана и заливаем свежую; field_events не трогаем)
  console.log('  Очистка старых строк plan_items...');
  const { error: delErr } = await supabase.from('plan_items').delete().neq('id', 0);
  if (delErr) throw new Error(`Ошибка очистки plan_items: ${delErr.message}`);

  const newMetaMap = new Map<string, { prob_pass_min_pack: number; expected_value_kzt: number }>();
  for (const m of webJson.plan_new_meta ?? []) {
    newMetaMap.set(`${m.rep_id}|${m.outlet_id}|${m.sku_id}`, {
      prob_pass_min_pack: Number(m.prob_pass_min_pack),
      expected_value_kzt: Number(m.expected_value_kzt),
    });
  }

  const planRaw = readCsv(path.join(SUB_DIR, 'plan.csv'));
  const planRows = planRaw.map((r) => {
    const key = `${r.rep_id}|${r.outlet_id}|${r.sku_id}`;
    const meta = r.action === 'new' ? newMetaMap.get(key) : undefined;
    return {
      rep_id: r.rep_id,
      outlet_id: r.outlet_id,
      sku_id: r.sku_id,
      action: r.action,
      units: toNum(r.units),
      amount_kzt: toNum(r.amount_kzt),
      kg: toNum(r.kg),
      reason: r.reason ?? '',
      prob_pass_min_pack: meta ? meta.prob_pass_min_pack : r.action === 'current' ? 1 : 0,
      expected_value_kzt: meta ? meta.expected_value_kzt : toNum(r.amount_kzt),
    };
  });
  await runInBatches('plan_items', planRows, 'insert', 1000, 4);

  // 5. outlet_sku_categories (120 000 строк)
  const catRaw = readCsv(path.join(SUB_DIR, 'categories.csv'));
  const catRows = catRaw.map((r) => ({
    outlet_id: r.outlet_id,
    sku_id: r.sku_id,
    category: r.category,
  }));
  await runInBatches('outlet_sku_categories', catRows, 'upsert', 1500, 4);

  // 6. model_report (сводка метрик + очистка + сезонность для экрана ModelInsights)
  const reportPayload = {
    ...(webJson.model_report ?? {}),
    clean_stats: webJson.clean_stats ?? {},
    winter_seasonality: webJson.winter_seasonality ?? {},
    generated_at_utc: webJson.generated_at_utc ?? new Date().toISOString(),
  };
  const { error: repErr } = await supabase.from('model_report').upsert({
    id: 'latest',
    payload: reportPayload,
    updated_at: new Date().toISOString(),
  });
  if (repErr) throw new Error(`Ошибка записи model_report: ${repErr.message}`);
  console.log('  model_report: 1 / 1 — OK');

  console.log(`\nЗаливка завершена за ${((Date.now() - t0) / 1000).toFixed(1)} сек.`);
}

main().catch((err) => {
  console.error('\nFAIL:', err);
  process.exit(1);
});
