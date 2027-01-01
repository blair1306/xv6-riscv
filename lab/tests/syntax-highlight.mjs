import assert from "node:assert/strict";
import { tokenizeCWindow, tokenizeDisasm } from "../public/syntax.js";
import { explainInstruction } from "../public/disasm-explain.js";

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

// Shapes below mirror metadata disasm tuples: [bytes, objdump mnemonic/operands].
const explainTuple = ([, asmText]) => explainInstruction(asmText);
assert.match(explainTuple(["854e", "mv a0,s3"]), /copies s3 to a0/);
assert.match(explainTuple(["9726", "add a4,a4,s1"]), /adds a4 and s1/);
assert.match(explainTuple(["4929", "li s2,10"]), /immediate 10/);
assert.match(explainTuple(["7131", "addi sp,sp,-192"]), /immediate -192/);
assert.equal(explainTuple(["c3a1", "c.beqz a5,80000570 <printk+0x66>"]), null); // compressed mnemonic spelling is intentionally unknown
assert.match(explainTuple(["f8f43423", "sd a5,-120(s0)"]), /stores a5 .* s0 plus offset -120/);
assert.match(explainTuple(["dcc7a783", "lw a5,-564(a5) # 8000a2f4 <panicking>"]), /32-bit signed .* offset -564/);
assert.match(explainTuple(["000a4503", "lbu a0,0(s4)"]), /8-bit unsigned/);
assert.match(explainTuple(["02f70863", "beq a4,a5,800003c4 <consoleintr+0x108>"]), /branches to/);
assert.match(explainTuple(["c3a1", "beqz a5,80000570 <printk+0x66>"]), /branches to .* if a5 equals zero/);
assert.match(explainTuple(["e925", "bnez a0,80000238 <consoleread+0xc0>"]), /differs from zero/);
assert.match(explainTuple(["eddff0ef", "jal 8000028a <consputc>"]), /omitted destination register is ra/);
assert.match(explainTuple(["b771", "j 80000494 <printint+0x14>"]), /without keeping a return address/);
assert.match(explainTuple(["854e", "mv a0,a0"]), /identical source and destination/);
assert.match(explainTuple(["854e", "mv zero,a0"]), /writes to the zero register are ignored/);
assert.match(explainTuple(["00000013", "addi zero,a0,1"]), /result is discarded/);
assert.match(explainTuple(["8082", "jr ra"]), /address held in ra/);
assert.match(explainTuple(["8082", "ret"]), /returns using the address held in ra/);
assert.match(explainTuple(["00000073", "ecall"]), /environment call/);
assert.match(explainTuple(["10200073", "sret"]), /not inferred here/);
assert.equal(explainTuple(["c401", "c.beqz s0,80001000 <label>"]), null);
assert.equal(explainTuple(["000080e7", "jalr a0,0(ra) # ambiguous"]), null);
console.log("syntax highlighting tokenizer checks passed");
