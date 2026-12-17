import { readFileSync } from "fs";
import { join } from "path";
import {
  DEFAULT_FEATURE_FLAGS,
  FEATURE_FLAG_ROUTES,
  parseFeatureFlagOverrides,
  resolveFeatureFlags,
} from "../services/featureFlags";

describe("parseFeatureFlagOverrides", () => {
  it("returns no overrides for undefined/empty input", () => {
    expect(parseFeatureFlagOverrides(undefined)).toEqual({});
    expect(parseFeatureFlagOverrides("")).toEqual({});
  });

  it("parses name:true,other:false pairs for known flags", () => {
    expect(parseFeatureFlagOverrides("recovery:true,multisig:false")).toEqual({
      recovery: true,
      multisig: false,
    });
  });

  it("is case-insensitive on the boolean value and tolerates whitespace", () => {
    expect(parseFeatureFlagOverrides(" recovery : TRUE , multisig: False ")).toEqual({
      recovery: true,
      multisig: false,
    });
  });

  it("ignores unknown flag names instead of adding them", () => {
    expect(parseFeatureFlagOverrides("notARealFlag:true")).toEqual({});
  });

  it("ignores malformed pairs (missing colon, non-boolean value) instead of throwing", () => {
    expect(() => parseFeatureFlagOverrides("garbage,recovery:maybe,:true")).not.toThrow();
    expect(parseFeatureFlagOverrides("garbage,recovery:maybe,:true")).toEqual({});
  });
});

describe("resolveFeatureFlags", () => {
  it("returns exactly the default flags when there is no override", () => {
    expect(resolveFeatureFlags(undefined)).toEqual(DEFAULT_FEATURE_FLAGS);
  });

  it("applies overrides on top of the defaults without dropping unrelated flags", () => {
    const resolved = resolveFeatureFlags("recovery:true");
    expect(resolved.recovery).toBe(true);
    expect(resolved.multisig).toBe(DEFAULT_FEATURE_FLAGS.multisig);
    expect(resolved.feeBump).toBe(DEFAULT_FEATURE_FLAGS.feeBump);
  });
});

describe("FEATURE_FLAG_ROUTES", () => {
  it("declares the routes for every flag", () => {
    for (const name of Object.keys(DEFAULT_FEATURE_FLAGS)) {
      const routes = FEATURE_FLAG_ROUTES[name as keyof typeof FEATURE_FLAG_ROUTES];
      expect(routes?.length).toBeGreaterThan(0);
    }
  });

  it("every flag names a route that is registered in its router", () => {
    for (const [name, routes] of Object.entries(FEATURE_FLAG_ROUTES)) {
      for (const { file, path } of routes) {
        const source = readFileSync(join(__dirname, "..", "routes", file), "utf8");
        const registered = source.includes(`"${path}"`) || source.includes(`'${path}'`);
        if (!registered) {
          throw new Error(`flag "${name}" references missing route ${path} in routes/${file}`);
        }
      }
    }
  });
});
