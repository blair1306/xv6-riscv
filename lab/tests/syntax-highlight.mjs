import assert from "node:assert/strict";
import { tokenizeCWindow, tokenizeDisasm } from "../public/syntax.js";

const lines = ["// <guest>", "/* open", "still */ int value = 0x2a; const char *s = \"a\\\"b\"; // tail", "#define X 'q'"];
const rendered = tokenizeCWindow(lines, 2, 3);
assert.equal(rendered[0].map((t) => t.text).join(""), lines[2]);
assert.equal(rendered[1].map((t) => t.text).join(""), lines[3]);
assert.equal(rendered[0][0].kind, "comment");
assert.ok(rendered[0].some((t) => t.kind === "keyword" && t.text === "int"));
assert.ok(rendered[0].some((t) => t.kind === "number" && t.text === "0x2a"));
assert.ok(rendered[0].some((t) => t.kind === "string" && t.text === '"a\\"b"'));
assert.ok(rendered[1].some((t) => t.kind === "preprocessor"));

const checkAsm = (asm) => {
  const tokens = tokenizeDisasm(asm);
  assert.equal(tokens.map((t) => t.text).join(""), asm);
  return tokens;
};
const asm = "addi x10, a0, -4 # <safe>";
const tokens = checkAsm(asm);
assert.ok(tokens.some((t) => t.kind === "mnemonic" && t.text === "addi"));
assert.ok(tokens.some((t) => t.kind === "register" && t.text === "x10"));
assert.ok(tokens.some((t) => t.kind === "register" && t.text === "a0"));
assert.ok(tokens.some((t) => t.kind === "number" && t.text === "-4"));
assert.ok(tokens.some((t) => t.kind === "comment" && t.text === "# <safe>"));

const compressed = checkAsm("0001  c.beqz s0, a034 <target>");
assert.ok(compressed.some((t) => t.kind === "mnemonic" && t.text === "c.beqz"));
assert.ok(compressed.some((t) => t.kind === "target" && t.text === "a034 <target>"));
assert.ok(checkAsm("c.addi4spn a0, sp, 16").some((t) => t.kind === "mnemonic" && t.text === "c.addi4spn"));
const aliases = checkAsm("ret fp, x31, f0, x32, f33, t99, call");
assert.deepEqual(aliases.filter((t) => t.kind === "register").map((t) => t.text), ["fp", "x31", "f0"]);
assert.equal(aliases.filter((t) => t.kind === "mnemonic").map((t) => t.text).join(","), "ret");
assert.ok(aliases.some((t) => t.text === "call" && t.kind === ""));
const symbol = checkAsm("lw a0, x10(a1) <t3>");
assert.equal(symbol.filter((t) => t.kind === "register").map((t) => t.text).join(","), "a0,x10,a1");
assert.ok(symbol.some((t) => t.kind === "target" && t.text === "<t3>"));
assert.ok(!symbol.some((t) => t.kind === "register" && t.text === "t3"));
assert.equal(checkAsm(".word 0xdeadbeef")[0].kind, "directive");
console.log("syntax highlighting tokenizer checks passed");
