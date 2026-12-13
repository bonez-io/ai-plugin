// Import this FIRST in any test that loads plugin code (`import "./lib/isolated-env.mjs"`), before the module under test.
//
// It points the process, and every child it starts, away from the developer's real files and credential stores:
//   - HOME and USERPROFILE are a fresh temporary folder, so nothing under ~ is read or written;
//   - BONEZ_CREDENTIAL_STORE=file and a credentials file inside that folder, so the OS keychain is never chosen;
//   - fake `security` and `secret-tool` helpers come first on PATH. They only append their arguments to a log and fail,
//     so a code path that reaches for the OS store anyway is recorded (assertNoCredentialHelperCalls) and gets nothing.
// Nothing here signs in anywhere or touches a real account.
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { delimiter, join } from "node:path"
import assert from "node:assert/strict"

export const TEST_HOME = mkdtempSync(join(tmpdir(), "bonez-test-home-"))
const BIN = join(TEST_HOME, "fake-os-helpers")
const CALLS = join(TEST_HOME, "credential-helper-calls.log")

mkdirSync(BIN, { recursive: true })
for (const name of ["security", "secret-tool"]) {
  writeFileSync(join(BIN, name), `#!/bin/sh\necho "${name} $*" >> "${CALLS}"\nexit 1\n`)
  chmodSync(join(BIN, name), 0o755)
  // Windows resolves a .cmd on PATH.
  writeFileSync(join(BIN, `${name}.cmd`), `@echo off\r\necho ${name} %* >> "${CALLS}"\r\nexit /b 1\r\n`)
}

Object.assign(process.env, {
  HOME: TEST_HOME,
  USERPROFILE: TEST_HOME,
  BONEZ_CREDENTIAL_STORE: "file",
  BONEZ_CREDENTIALS_FILE: join(TEST_HOME, ".bonez", "credentials.json"),
  PATH: `${BIN}${delimiter}${process.env.PATH ?? ""}`,
  BONEZ_CAPTURE_OFFER: "0",
})
delete process.env.DBUS_SESSION_BUS_ADDRESS
delete process.env.CLAUDE_PLUGIN_DATA

export const credentialHelperCalls = () => (existsSync(CALLS) ? readFileSync(CALLS, "utf8").split("\n").filter(Boolean) : [])

export function assertNoCredentialHelperCalls() {
  assert.deepEqual(credentialHelperCalls(), [], "no code path may reach for the OS credential store")
}

// The environment for a child process of a test: the same isolation, whatever else the test adds.
export const isolatedChildEnv = (extra = {}) => ({ ...process.env, ...extra })

export function removeTestHome() {
  rmSync(TEST_HOME, { recursive: true, force: true })
}
