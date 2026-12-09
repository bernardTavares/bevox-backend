/**
 * The version of the harness contract this backend implements and expects
 * from the harness instances (their heartbeat carries `contract_version`).
 * test/unit/harness-contract-version.test.ts pins it to `info.version` of the
 * vendored YAML (openapi/vendor/agent-harness-v1.yaml).
 */
export const HARNESS_CONTRACT_VERSION = "1.2.0";
