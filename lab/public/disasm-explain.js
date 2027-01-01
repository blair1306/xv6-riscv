// Text-only interpretation of common RISC-V objdump spellings.
export function explainInstruction(text) {
  const s = String(text || "").trim().replace(/\s+#.*$/, "").replace(/\s+/g, " ");
  const m = s.match(/^([a-z][a-z0-9.]*)\s*(.*?)$/i);
  if (!m) return null;
  const op = m[1].toLowerCase(), args = m[2].trim();
  const regs = "x(?:[0-9]|[12][0-9]|3[01])|zero|ra|sp|gp|tp|t[0-6]|s(?:[0-9]|1[01])|a[0-7]";
  const reg = `(?:${regs})`;
  let a;
  if ((a = args.match(new RegExp(`^(${reg}),\\s*(${reg})$`, "i")))) {
    if (op === "mv") {
      if (a[1] === "zero") return "Interpretation: copies the source to x0; writes to the zero register are ignored.";
      if (a[1] === a[2]) return "Interpretation: mv has identical source and destination; the register value is unchanged.";
      return `Interpretation: copies ${a[2]} to ${a[1]}.`;
    }
  }
  if ((a = args.match(new RegExp(`^(${reg}),\\s*(${reg}),\\s*(${reg})$`, "i"))) && op === "add")
    return a[1] === "zero" ? "Interpretation: adds the source registers; the result is discarded because writes to the zero register are ignored." : `Interpretation: adds ${a[2]} and ${a[3]} and writes the result to ${a[1]}.`;
  if ((a = args.match(new RegExp(`^(${reg}),\\s*(-?(?:0x[\\da-f]+|\\d+))$`, "i"))) && op === "li")
    return a[1] === "zero" ? "Interpretation: the immediate is discarded because writes to the zero register are ignored." : `Interpretation: loads the immediate ${a[2]} into ${a[1]}.`;
  if ((a = args.match(new RegExp(`^(${reg}),\\s*(${reg}),\\s*(-?(?:0x[\\da-f]+|\\d+))$`, "i"))) && op === "addi")
    return a[1] === "zero" ? "Interpretation: adds the immediate to the source; the result is discarded because writes to the zero register are ignored." : `Interpretation: adds immediate ${a[3]} to ${a[2]} and writes the result to ${a[1]}.`;
  if ((a = args.match(new RegExp(`^(${reg}),\\s*(-?(?:0x[\\da-f]+|\\d+))\\((${reg})\\)$`, "i")))) {
    const width = ({lb:"8-bit signed", lbu:"8-bit unsigned", lh:"16-bit signed", lhu:"16-bit unsigned", lw:"32-bit signed", lwu:"32-bit unsigned", ld:"64-bit", sb:"8-bit", sh:"16-bit", sw:"32-bit", sd:"64-bit"})[op];
    if (width && op[0] === "l") return `Interpretation: loads ${width} data from memory at ${a[3]} plus offset ${a[2]} into ${a[1]}.`;
    if (width && op[0] === "s") return `Interpretation: stores ${a[1]} (${width} width) to memory at ${a[3]} plus offset ${a[2]}.`;
  }
  if ((a = args.match(new RegExp(`^(${reg}),\\s*(${reg}),\\s*([^,]+)$`, "i"))) && ["beq","bne","blt","bge","bltu","bgeu"].includes(op))
    return `Interpretation: branches to ${a[3]} if ${a[1]} ${({beq:"equals",bne:"differs from",blt:"is less than",bge:"is greater than or equal to",bltu:"is unsigned-less than",bgeu:"is unsigned-greater than or equal to"})[op]} ${a[2]}; otherwise execution continues sequentially.`;
  if ((a = args.match(new RegExp(`^(${reg}),\\s*([^,]+)$`, "i"))) && ["beqz","bnez"].includes(op))
    return `Interpretation: branches to ${a[2]} if ${a[1]} ${op === "beqz" ? "equals" : "differs from"} zero; otherwise execution continues sequentially.`;
  if ((a = args.match(new RegExp(`^(${reg}),\\s*([^,]+)$`, "i"))) && op === "jal")
    return a[1] === "zero" ? `Interpretation: jumps to ${a[2]}; the return address is discarded because writes to the zero register are ignored.` : `Interpretation: calls/jumps to ${a[2]} and writes the return address to ${a[1]}.`;
  if ((a = args.match(/^([^,]+)$/)) && op === "jal")
    return `Interpretation: calls/jumps to ${a[1]}; the omitted destination register is ra.`;
  if ((a = args.match(/^([^,]+)$/)) && op === "j")
    return `Interpretation: jumps to ${a[1]} without keeping a return address.`;
  if ((a = args.match(new RegExp(`^(${reg})$`, "i"))) && op === "jr")
    return `Interpretation: jumps to the address held in ${a[1]}.`;
  if (!args && op === "ret") return "Interpretation: returns using the address held in ra.";
  if (!args && op === "ecall") return "Interpretation: requests an environment call; its handling depends on the execution environment.";
  if (!args && op === "sret") return "Interpretation: executes the supervisor return instruction; resulting privilege/control state is not inferred here.";
  return null;
}
