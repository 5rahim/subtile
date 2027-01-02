// V8 checks memory.copy and memory.fill against a memory size that each thread caches. After another thread grows the
// memory, both trap on valid addresses. memory.size reads the same cached value, but memory.grow updates it, so every
// copy and fill goes through a function that calls memory.grow(0) when an address is past the size its thread last saw.
import { execFileSync } from "node:child_process";
import { readFileSync, rmSync, writeFileSync } from "node:fs";

const [wasmPath, wasmOpt, ...features] = process.argv.slice(2);
const textPath = `${wasmPath}.wat`;

const past = (start) => `(i32.gt_u (i32.add (local.get ${start}) (local.get $count)) (global.get $subtile_known_size))`;
const update = "(global.set $subtile_known_size (i32.shl (memory.grow (i32.const 0)) (i32.const 16)))";
const guards = `
 (global $subtile_known_size (mut i32) (i32.const 0))
 (func $subtile_memory_copy (param $target i32) (param $source i32) (param $count i32)
  (if (i32.or ${past("$target")} ${past("$source")}) (then ${update}))
  (memory.copy (local.get $target) (local.get $source) (local.get $count)))
 (func $subtile_memory_fill (param $target i32) (param $value i32) (param $count i32)
  (if ${past("$target")} (then ${update}))
  (memory.fill (local.get $target) (local.get $value) (local.get $count)))
`;

execFileSync(wasmOpt, [wasmPath, ...features, "-q", "-S", "-o", textPath]);
let replaced = 0;
const text = readFileSync(textPath, "utf8").replace(/\(memory\.(copy|fill)(?=\s)/gu, (_, name) => {
  replaced += 1;
  return `(call $subtile_memory_${name}`;
});
if (replaced === 0) throw new Error(`no memory.copy or memory.fill found in ${wasmPath}`);
const end = text.lastIndexOf(")");
writeFileSync(textPath, `${text.slice(0, end)}${guards})\n`);
execFileSync(wasmOpt, [textPath, ...features, "-q", "--optimize-level=2", "--generate-stack-ir", "--optimize-stack-ir", "-o", wasmPath]);
rmSync(textPath);
console.log(`guarded ${replaced} memory.copy and memory.fill instructions`);
