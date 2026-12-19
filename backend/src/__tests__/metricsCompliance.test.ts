import {
  Counter,
  Gauge,
  Histogram,
  escapeHelp,
  escapeLabelValue,
  exponentialBuckets,
  formatPrometheusValue,
  linearBuckets,
  metrics,
  parseBucketConfig,
  renderMetrics,
  resetMetrics,
} from "../services/metrics";

/**
 * Strict validator for Prometheus text exposition format 0.0.4:
 * - `# HELP <metric_name> <docstring>`
 * - `# TYPE <metric_name> (counter|gauge|histogram|summary|untyped)`
 * - `<metric_name>[{label="escaped_val",...}] <value>`
 */
function assertValidPrometheusExposition(text: string): void {
  expect(text.endsWith("\n")).toBe(true);
  const lines = text.split("\n").slice(0, -1);

  const helpRe = /^# HELP ([a-zA-Z_:][a-zA-Z0-9_:]*) (.*)$/;
  const typeRe = /^# TYPE ([a-zA-Z_:][a-zA-Z0-9_:]*) (counter|gauge|histogram|summary|untyped)$/;
  const sampleRe =
    /^([a-zA-Z_:][a-zA-Z0-9_:]*)(\{[a-zA-Z_][a-zA-Z0-9_]*="(?:[^"\\\n]|\\["\\n])*"(?:,[a-zA-Z_][a-zA-Z0-9_]*="(?:[^"\\\n]|\\["\\n])*")*\})? ([+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?|[+-]Inf|NaN)$/;

  for (const line of lines) {
    if (line.startsWith("# HELP ")) {
      expect(line).toMatch(helpRe);
    } else if (line.startsWith("# TYPE ")) {
      expect(line).toMatch(typeRe);
    } else {
      expect(line).toMatch(sampleRe);
    }
  }
}

describe("Metrics registry Prometheus exposition compliance (#412)", () => {
  beforeEach(() => {
    resetMetrics();
  });

  it("escapes backslashes, double quotes, and newlines in label values", () => {
    expect(escapeLabelValue('a\\b"c\nd')).toBe('a\\\\b\\"c\\nd');
    expect(escapeHelp("line1\nline2\\end")).toBe("line1\\nline2\\\\end");
  });

  it("formats special float values per Prometheus spec", () => {
    expect(formatPrometheusValue(Infinity)).toBe("+Inf");
    expect(formatPrometheusValue(-Infinity)).toBe("-Inf");
    expect(formatPrometheusValue(NaN)).toBe("NaN");
    expect(formatPrometheusValue(42.5)).toBe("42.5");
  });

  it("renders Prometheus-compliant output for populated registry metrics", () => {
    metrics.httpRequestsTotal.inc({ method: "GET", route: '/api/"v1"\nhealth', status: "200" });
    metrics.httpRequestDurationMs.observe(42, { method: "GET", route: "/api/v1/health" });
    metrics.indexerLagLedgers.set(3);

    const output = renderMetrics();
    assertValidPrometheusExposition(output);
    expect(output).toContain('route="/api/\\"v1\\"\\nhealth"');
  });

  it("normalizes unsorted and duplicate histogram bucket configs", () => {
    const h = new Histogram("custom_latency_ms", "Custom latency", [100, 10, 50, 10, Infinity, NaN]);
    expect(h.getBuckets()).toEqual([10, 50, 100]);

    h.observe(25, { route: "/pay", le: "ignored" });
    const output = h.render().join("\n") + "\n";
    assertValidPrometheusExposition(output);
    expect(output).toContain('custom_latency_ms_bucket{route="/pay",le="10"} 0');
    expect(output).toContain('custom_latency_ms_bucket{route="/pay",le="50"} 1');
    expect(output).toContain('custom_latency_ms_bucket{route="/pay",le="+Inf"} 1');
    expect(output).toContain('custom_latency_ms_sum{route="/pay"} 25');
    expect(output).toContain('custom_latency_ms_count{route="/pay"} 1');
  });

  it("generates linear and exponential buckets and parses env bucket configs", () => {
    expect(linearBuckets(10, 10, 4)).toEqual([10, 20, 30, 40]);
    expect(exponentialBuckets(5, 2, 4)).toEqual([5, 10, 20, 40]);
    expect(parseBucketConfig("500, 10, 100, 10, bad")).toEqual([10, 100, 500]);
    expect(parseBucketConfig("", [1, 2, 3])).toEqual([1, 2, 3]);
  });

  it("renders valid Counter and Gauge with special values", () => {
    const c = new Counter("test_counter_total", "Help with\nnewline");
    c.inc({ reason: 'bad "input"\npath\\1' }, 3);
    const g = new Gauge("test_gauge", "Gauge help");
    g.set(Infinity, { kind: "inf" });

    assertValidPrometheusExposition([...c.render(), ...g.render()].join("\n") + "\n");
  });
});
