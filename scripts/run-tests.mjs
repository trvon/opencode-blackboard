import { spawnSync } from "node:child_process"
import { readdirSync, rmSync } from "node:fs"
import path from "node:path"

function run(command, args) {
  const result = spawnSync(command, args, { stdio: "inherit" })
  if (result.error) {
    console.error(result.error.message)
    process.exit(1)
  }
  return result.status ?? 1
}

rmSync(".test-build", { recursive: true, force: true })
const tscBin = path.join("node_modules", "typescript", "bin", "tsc")
const compiled = run(process.execPath, [tscBin, "-p", "tsconfig.test.json"])
if (compiled !== 0) process.exit(compiled)

function collectTests(dir) {
  const out = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) out.push(...collectTests(full))
    else if (entry.isFile() && entry.name.endsWith(".test.js")) out.push(full)
  }
  return out
}

const tests = collectTests(path.join(".test-build", "tests")).sort()
if (tests.length === 0) {
  console.error("No compiled tests found in .test-build/tests")
  process.exit(1)
}
process.exit(run(process.execPath, ["--test", ...tests]))
