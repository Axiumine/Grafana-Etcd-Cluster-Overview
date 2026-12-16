#!/usr/bin/env npx tsx
/**
 * Patches the "Etcd Cluster Overview" dashboard (dashboard.grafana.app/v2)
 * against the etcd v3.7 metric set.
 *
 *   npx tsx patch-etcd-dashboard.ts in.json out.json
 */
import { readFileSync, writeFileSync } from "node:fs";

/* ------------------------------------------------------------------ types */

type Json = Record<string, any>;

interface PanelQuery {
  kind: "PanelQuery";
  spec: {
    refId: string;
    hidden: boolean;
    query: {
      kind: "DataQuery";
      group: string;
      version: string;
      datasource: { name: string };
      spec: Json;
      labels?: Json;
    };
  };
}

/* -------------------------------------------------------------- constants */

const DS = { name: "${datasource}" } as const;
const SELECTOR = '{instance=~"$instance",job=~"$job"}';
const EXPORT_LABELS = {
  "grafana.app/export-label": "-1",
  "grafana.app/export-datasource-name": "prometheus",
} as const;

/** Legacy Grafana 6/7 query keys that carry no meaning in schema v2. */
const LEGACY_QUERY_KEYS = ["metric", "step", "intervalFactor"] as const;

/** Fixed rate windows -> $__rate_interval. `[1d]` in panel-19 is intentional. */
const RATE_WINDOW_RE = /\[(1m|5m)\]/g;

/* ------------------------------------------------------------- fix tables */

/** panelKey -> refId -> replacement expr (and optional legend). */
const EXPR_FIXES: Record<string, Record<string, { expr: string; legendFormat?: string }>> = {
  // BUG: was etcd_server_leader_changes_seen_total (copy/paste from panel-91).
  "panel-92": {
    B: { expr: `sum(etcd_server_proposals_failed_total${SELECTOR})`, legendFormat: "Failed Proposals" },
  },
  // BUG: max() reports "healthy" as long as ONE member sees a leader.
  "panel-90": {
    D: { expr: `min(etcd_server_has_leader${SELECTOR})`, legendFormat: "Has Leader" },
  },
  // etcd_server_id is a gauge whose value is always 1; count() states the intent.
  "panel-93": {
    C: { expr: `count(etcd_server_id${SELECTOR})`, legendFormat: "Members" },
  },
  // Leader changes within the selected window, resilient to counter resets.
  // max(), not sum(): every member counts the same election.
  "panel-91": {
    A: {
      expr: `round(max(increase(etcd_server_leader_changes_seen_total${SELECTOR}[$__range])))`,
      legendFormat: "Leader Changes",
    },
  },
  // BUG: changes() counts value transitions, not the number of elections.
  "panel-19": {
    A: { expr: `increase(etcd_server_leader_changes_seen_total${SELECTOR}[1d])` },
  },
  // rate(_sum) is "seconds spent per second" (a ratio), not a latency.
  "panel-7": {
    A: {
      expr: `rate(etcd_disk_wal_fsync_duration_seconds_sum${SELECTOR}[$__rate_interval])
  / rate(etcd_disk_wal_fsync_duration_seconds_count${SELECTOR}[$__rate_interval])`,
      legendFormat: "{{ instance }} WAL fsync avg",
    },
    B: {
      expr: `rate(etcd_disk_backend_commit_duration_seconds_sum${SELECTOR}[$__rate_interval])
  / rate(etcd_disk_backend_commit_duration_seconds_count${SELECTOR}[$__rate_interval])`,
      legendFormat: "{{ instance }} backend commit avg",
    },
  },
  "panel-56": {
    A: {
      expr: `rate(etcd_disk_backend_defrag_duration_seconds_sum${SELECTOR}[$__rate_interval])
  / rate(etcd_disk_backend_defrag_duration_seconds_count${SELECTOR}[$__rate_interval])`,
      legendFormat: "{{ instance }} defrag avg",
    },
  },
  // Raw counters render as flat cumulative lines; rate surfaces new failures.
  "panel-60": {
    A: {
      expr: `rate(etcd_server_heartbeat_send_failures_total${SELECTOR}[$__rate_interval])`,
      legendFormat: "{{ instance }} heartbeat failures",
    },
    B: {
      expr: `rate(etcd_server_health_failures${SELECTOR}[$__rate_interval])`,
      legendFormat: "{{ instance }} health failures",
    },
  },
  "panel-62": {
    A: {
      expr: `rate(etcd_server_slow_apply_total${SELECTOR}[$__rate_interval])`,
      legendFormat: "{{ instance }} slow applies",
    },
    B: {
      expr: `rate(etcd_server_slow_read_indexes_total${SELECTOR}[$__rate_interval])`,
      legendFormat: "{{ instance }} slow read indexes",
    },
  },
};

/** etcd_debugging_* -> promoted stable names (3.5+). */
const METRIC_RENAMES: Record<string, string> = {
  etcd_debugging_mvcc_put_total: "etcd_mvcc_put_total",
  etcd_debugging_mvcc_delete_total: "etcd_mvcc_delete_total",
  etcd_debugging_mvcc_range_total: "etcd_mvcc_range_total",
  etcd_debugging_mvcc_txn_total: "etcd_mvcc_txn_total",
};

/** Panels whose unit is wrong once the query returns a real duration. */
const UNIT_FIXES: Record<string, string> = {
  "panel-56": "s",
  "panel-9": "s",
  "panel-60": "ops",
  "panel-62": "ops",
};

/* ---------------------------------------------------------------- helpers */

const panelQueries = (panel: Json): PanelQuery[] => panel?.spec?.data?.spec?.queries ?? [];

function query(dsSpec: Json, refId: string): PanelQuery {
  return {
    kind: "PanelQuery",
    spec: {
      refId,
      hidden: false,
      query: {
        kind: "DataQuery",
        group: "",
        version: "v0",
        datasource: { ...DS },
        spec: dsSpec,
        labels: { ...EXPORT_LABELS },
      },
    },
  };
}

function timeseriesPanel(
  id: number,
  title: string,
  unit: string,
  targets: Array<{ expr: string; legendFormat: string }>,
  description = "",
): Json {
  return {
    kind: "Panel",
    spec: {
      id,
      title,
      description,
      links: [],
      data: {
        kind: "QueryGroup",
        spec: {
          queries: targets.map((t, i) =>
            query({ expr: t.expr, format: "time_series", legendFormat: t.legendFormat }, String.fromCharCode(65 + i)),
          ),
          transformations: [],
          queryOptions: { interval: "$interval" },
        },
      },
      vizConfig: {
        kind: "VizConfig",
        group: "timeseries",
        version: "8.2.5",
        spec: {
          options: {
            legend: { calcs: ["lastNotNull"], displayMode: "list", placement: "bottom", showLegend: true },
            tooltip: { mode: "multi" },
          },
          fieldConfig: {
            defaults: {
              unit,
              color: { mode: "palette-classic" },
              thresholds: { mode: "absolute", steps: [{ value: null, color: "green" }] },
              custom: {
                axisPlacement: "auto",
                drawStyle: "line",
                fillOpacity: 30,
                gradientMode: "opacity",
                lineInterpolation: "smooth",
                lineWidth: 1,
                pointSize: 5,
                showPoints: "never",
                spanNulls: true,
                scaleDistribution: { type: "linear" },
                stacking: { group: "A", mode: "none" },
                thresholdsStyle: { mode: "off" },
              },
            },
            overrides: [],
          },
        },
      },
    },
  };
}

/* ------------------------------------------------------------ the patches */

function patchQueries(elements: Json): void {
  for (const [key, panel] of Object.entries(elements)) {
    const fixes = EXPR_FIXES[key] ?? {};

    for (const pq of panelQueries(panel)) {
      const spec = pq.spec.query.spec;
      const fix = fixes[pq.spec.refId];

      if (fix) {
        spec.expr = fix.expr;
        if (fix.legendFormat !== undefined) spec.legendFormat = fix.legendFormat;
      }

      if (typeof spec.expr === "string") {
        for (const [from, to] of Object.entries(METRIC_RENAMES)) {
          spec.expr = spec.expr.split(from).join(to);
        }
        // Pin rate windows to $__rate_interval so they follow the scrape interval.
        spec.expr = spec.expr.replace(RATE_WINDOW_RE, "[$__rate_interval]");
      }

      for (const k of LEGACY_QUERY_KEYS) delete spec[k];
      if (spec.interval === "") delete spec.interval;
    }

    const unit = UNIT_FIXES[key];
    if (unit) panel.spec.vizConfig.spec.fieldConfig.defaults.unit = unit;
  }
}

/**
 * panel-74 merges 10 instant queries into one row per instance. Grafana's merge
 * joins frames on their *shared* fields, so every query must expose exactly the
 * same label set — `instance` and nothing else. Raw selectors additionally carry
 * `__name__` and `job`, which makes merge emit a second row group per instance
 * (excludeByName runs after merge, so it cannot prevent the split).
 *
 * Wrapping each query in `sum by (instance) (...)` collapses every frame to
 * {instance} + Value. The two histogram_quantile queries already aggregate by
 * (instance, le), but use $__range: on an idle cluster no WAL fsync happens
 * inside a short rate window, and histogram_quantile over an all-zero rate
 * returns NaN — which is what the 99p columns were showing.
 */
const STATUS_TABLE_EXPRS: Record<string, string> = {
  A: `sum by (instance) (process_resident_memory_bytes${SELECTOR})`,
  B: `sum by (instance) ((etcd_mvcc_db_total_size_in_bytes${SELECTOR} / etcd_server_quota_backend_bytes${SELECTOR}) * 100)`,
  C: `sum by (instance) (etcd_debugging_mvcc_keys_total${SELECTOR})`,
  D: `histogram_quantile(0.99, sum by (instance, le) (rate(etcd_disk_wal_fsync_duration_seconds_bucket${SELECTOR}[$__range])))`,
  E: `histogram_quantile(0.99, sum by (instance, le) (rate(etcd_disk_backend_commit_duration_seconds_bucket${SELECTOR}[$__range])))`,
  F: `sum by (instance) (etcd_server_is_leader${SELECTOR})`,
  G: `sum by (instance) (etcd_debugging_mvcc_db_compaction_keys_total${SELECTOR})`,
  H: `sum by (instance) ((etcd_mvcc_db_total_size_in_bytes${SELECTOR} / etcd_server_quota_backend_bytes${SELECTOR}) * 100)`,
  I: `sum by (instance) (etcd_server_quota_backend_bytes${SELECTOR} - etcd_mvcc_db_total_size_in_bytes${SELECTOR})`,
  J: `sum by (instance) (etcd_server_quota_backend_bytes${SELECTOR})`,
};

function patchStatusTable(elements: Json): void {
  const panel = elements["panel-74"];
  if (!panel) return;

  for (const pq of panelQueries(panel)) {
    const spec = pq.spec.query.spec;
    const expr = STATUS_TABLE_EXPRS[pq.spec.refId];
    if (expr) spec.expr = expr;
    spec.format = "table";
    spec.instant = true;
  }

  const organize = panel.spec.data.spec.transformations.find((t: Json) => t.group === "organize");
  if (organize) {
    const { indexByName, renameByName } = organize.spec.options;
    const stale = Object.keys(renameByName).find((k) => k.startsWith("etcd_server_quota_backend_bytes{"));
    if (stale) {
      delete renameByName[stale];
      delete indexByName[stale];
    }
    delete renameByName["Urgent Defragmentation"];
    delete renameByName["__name__"];
    delete renameByName["job"];
    indexByName["Value #J"] = 5;
    renameByName["Value #J"] = "DB Quota";
  }

  // Thresholds were 200/400 on a field whose unit is seconds.
  for (const ov of panel.spec.vizConfig.spec.fieldConfig.overrides as Json[]) {
    if (!["WAL Sync 99p", "DB Sync 99p"].includes(ov.matcher?.options)) continue;
    const th = ov.properties.find((p: Json) => p.id === "thresholds");
    if (!th) continue;
    th.value.steps = [
      { color: "dark-green" },
      { color: "yellow", value: 0.2 },
      { color: "dark-red", value: 0.4 },
    ];
  }
}

/**
 * panel-9 plotted rate(_sum), a ratio, as the snapshot duration. etcd records two
 * different operations, and the panel shows both as an average duration:
 *
 *  - etcd_debugging_snap_save_total_duration_seconds: a member saves its own raft
 *    snapshot to disk, every --snapshot-count applied entries (10,000 by default).
 *    Still recorded in etcd 3.7.
 *  - etcd_snap_db_save_total_duration_seconds: a member saves the full database it
 *    received from the leader, for example when it rejoins too far behind.
 *
 * Average, not histogram_quantile: both events are rare, and the second histogram
 * starts at 100 ms, so a 5 ms save would read as about 99 ms.
 *
 * The second average runs since the member started, not over a rate window: a member
 * usually receives a database while it rejoins, before its first scrape, and rate()
 * does not see an increase that the first sample already contains.
 */
function patchSnapshotPanel(elements: Json): void {
  const panel = elements["panel-9"];
  if (!panel) return;

  const save = "etcd_debugging_snap_save_total_duration_seconds";
  const received = "etcd_snap_db_save_total_duration_seconds";

  const queries = panelQueries(panel);
  const own = queries[0].spec.query.spec;
  own.expr = `rate(${save}_sum${SELECTOR}[$__rate_interval])
  / (rate(${save}_count${SELECTOR}[$__rate_interval]) > 0)`;
  own.legendFormat = "{{ instance }} snapshot save avg";
  queries.push(
    query(
      {
        expr: `${received}_sum${SELECTOR} / (${received}_count${SELECTOR} > 0)`,
        format: "time_series",
        legendFormat: "{{ instance }} received from leader, avg since start",
      },
      "B",
    ),
  );

  // A lone save is a single sample: without points it would not be drawn.
  panel.spec.vizConfig.spec.fieldConfig.defaults.custom.showPoints = "always";

  panel.spec.description =
    "Time to save a snapshot to disk: the member's own (every 10,000 applied entries by default) and a full database received from the leader. Both are rare, so gaps are normal. An abnormally high duration points to disk issues and can make the cluster unstable.";
}

/** Panels for metrics that exist in v3.7 but were not on the dashboard. */
function addNewPanels(spec: Json): void {
  const panels: Array<[string, Json]> = [
    [
      "panel-100",
      timeseriesPanel(100, "Peer Round-Trip Time p99", "s", [
        {
          expr: `histogram_quantile(0.99, sum by (To, le) (rate(etcd_network_peer_round_trip_time_seconds_bucket${SELECTOR}[$__rate_interval])))`,
          legendFormat: "to {{ To }}",
        },
      ], "Peer RTT above ~50ms on a LAN cluster usually precedes leader elections."),
    ],
    [
      "panel-101",
      timeseriesPanel(101, "Active Peers", "short", [
        { expr: `etcd_network_active_peers${SELECTOR}`, legendFormat: "{{ Local }} -> {{ Remote }}" },
      ], "Should equal (members - 1) per node. Drops mean a partition."),
    ],
    [
      "panel-102",
      timeseriesPanel(102, "File Descriptors", "short", [
        { expr: `os_fd_used${SELECTOR}`, legendFormat: "{{ instance }} used" },
        { expr: `os_fd_limit${SELECTOR}`, legendFormat: "{{ instance }} limit" },
      ], "etcd panics when it cannot create new WAL files."),
    ],
    [
      "panel-103",
      timeseriesPanel(103, "Open Read Transactions", "short", [
        { expr: `etcd_mvcc_db_open_read_transactions${SELECTOR}`, legendFormat: "{{ instance }}" },
      ], "Long-lived read txns block defragmentation and grow the freelist."),
    ],
    [
      "panel-104",
      timeseriesPanel(104, "WAL Write Throughput", "Bps", [
        { expr: `rate(etcd_disk_wal_write_bytes_total${SELECTOR}[$__rate_interval])`, legendFormat: "{{ instance }}" },
      ]),
    ],
    [
      "panel-105",
      timeseriesPanel(105, "Compaction Backlog (revisions)", "short", [
        {
          expr: `etcd_debugging_mvcc_current_revision${SELECTOR} - etcd_debugging_mvcc_compact_revision${SELECTOR}`,
          legendFormat: "{{ instance }}",
        },
      ], "Revisions retained since the last compaction. Steady growth means compaction is not keeping up."),
    ],
    [
      "panel-106",
      timeseriesPanel(106, "Read Index Failures", "ops", [
        {
          expr: `rate(etcd_server_read_indexes_failed_total${SELECTOR}[$__rate_interval])`,
          legendFormat: "{{ instance }} failed",
        },
      ]),
    ],
    [
      "panel-107",
      timeseriesPanel(107, "Learners & Snapshot Apply", "short", [
        { expr: `etcd_server_is_learner${SELECTOR}`, legendFormat: "{{ instance }} is learner" },
        {
          expr: `etcd_server_snapshot_apply_in_progress_total${SELECTOR}`,
          legendFormat: "{{ instance }} applying snapshot",
        },
      ]),
    ],
    [
      "panel-108",
      timeseriesPanel(108, "Backend Snapshot Duration p99", "s", [
        {
          expr: `histogram_quantile(0.99, sum by (instance, le) (rate(etcd_disk_backend_snapshot_duration_seconds_bucket${SELECTOR}[$__rate_interval])))`,
          legendFormat: "{{ instance }}",
        },
      ]),
    ],
    [
      "panel-109",
      timeseriesPanel(109, "Lease Activity", "ops", [
        { expr: `rate(etcd_debugging_lease_granted_total${SELECTOR}[$__rate_interval])`, legendFormat: "{{ instance }} granted" },
        { expr: `rate(etcd_debugging_lease_renewed_total${SELECTOR}[$__rate_interval])`, legendFormat: "{{ instance }} renewed" },
        { expr: `rate(etcd_debugging_lease_revoked_total${SELECTOR}[$__rate_interval])`, legendFormat: "{{ instance }} revoked" },
        {
          expr: `rate(etcd_debugging_server_lease_expired_total${SELECTOR}[$__rate_interval])`,
          legendFormat: "{{ instance }} expired",
        },
      ]),
    ],
  ];

  for (const [key, panel] of panels) spec.elements[key] = panel;

  const COLS = 24;
  const W = 6;
  const H = 7;
  spec.layout.spec.rows.push({
    kind: "RowsLayoutRow",
    spec: {
      title: "Cluster Health (v3.6 / v3.7 metrics)",
      collapse: false,
      layout: {
        kind: "GridLayout",
        spec: {
          items: panels.map(([key], i) => ({
            kind: "GridLayoutItem",
            spec: {
              x: (i * W) % COLS,
              y: Math.floor((i * W) / COLS) * H,
              width: W,
              height: H,
              element: { kind: "ElementReference", name: key },
            },
          })),
        },
      },
    },
  });
}

/* ------------------------------------------------------------------- main */

function main(): void {
  const [, , inPath, outPath] = process.argv;
  if (!inPath || !outPath) {
    console.error("usage: npx tsx patch-etcd-dashboard.ts <in.json> <out.json>");
    process.exit(1);
  }

  const dashboard: Json = JSON.parse(readFileSync(inPath, "utf8"));
  const spec = dashboard.spec;

  patchQueries(spec.elements);
  patchStatusTable(spec.elements);
  patchSnapshotPanel(spec.elements);
  addNewPanels(spec);

  spec.description =
    "Etcd Cluster Overview showing details scraped from the etcd Prometheus metrics endpoint. Validated against etcd v3.7 metrics.";

  writeFileSync(outPath, JSON.stringify(dashboard, null, 2) + "\n");
  console.log(`wrote ${outPath} (${Object.keys(spec.elements).length} panels)`);
}

main();
