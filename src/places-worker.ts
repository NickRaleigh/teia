/**
 * Runs the Overture query in its own process. DuckDB's prebuilt binary needs a CPU with
 * AVX2; on older CPUs it dies with "Illegal instruction", which would take down whatever
 * process loaded it. Isolated here, only this worker dies and teia reports why.
 *
 * usage: node places-worker.ts '<json {bbox, minConfidence, release}>'  → JSON rows on stdout
 */
import { DuckDBInstance } from '@duckdb/node-api';

const { bbox, minConfidence, release } = JSON.parse(process.argv[2]) as
  { bbox: [number, number, number, number]; minConfidence: number; release: string };
const [x0, y0, x1, y1] = bbox.map(Number);
if (![x0, y0, x1, y1, Number(minConfidence)].every(Number.isFinite) || !/^[\w.-]+$/.test(release)) {
  throw new Error('bad arguments');
}

const conn = await (await DuckDBInstance.create(':memory:')).connect();
await conn.run(`INSTALL httpfs; LOAD httpfs; SET s3_region = 'us-west-2';`);
const reader = await conn.runAndReadAll(`
  SELECT id, names.primary AS name, basic_category AS category,
         array_to_string(taxonomy.hierarchy, ' > ') AS hierarchy, taxonomy.hierarchy[1] AS "group",
         addresses[1].freeform AS address, addresses[1].locality AS locality,
         websites[1] AS website, phones[1] AS phone,
         (bbox.xmin + bbox.xmax) / 2 AS lon, (bbox.ymin + bbox.ymax) / 2 AS lat, confidence
  FROM read_parquet('s3://overturemaps-us-west-2/release/${release}/theme=places/type=place/*', hive_partitioning = 1)
  WHERE bbox.xmin >= ${x0} AND bbox.xmax <= ${x1} AND bbox.ymin >= ${y0} AND bbox.ymax <= ${y1}
    AND confidence >= ${Number(minConfidence)}
    AND names.primary IS NOT NULL
    AND coalesce(operating_status, 'open') = 'open'`);
process.stdout.write(JSON.stringify(reader.getRowObjectsJson()));
conn.closeSync();
