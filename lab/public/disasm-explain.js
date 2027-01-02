// Text-only interpretation of common RISC-V objdump spellings.
const CSR_CONTEXT = {
  mcounteren: ["0x306", "machine counter-enable bits; controls which counters less-privileged code may read, not whether counters run"],
  scounteren: ["0x106", "supervisor counter-enable bits; controls which counters user code may read"],
  satp: ["0x180", "supervisor address-translation mode, ASID, and page-table root PPN"],
  scause: ["0x142", "cause code and interrupt flag for the most recent supervisor trap"],
  sepc: ["0x141", "saved supervisor trap PC"],
  stval: ["0x143", "trap-specific supervisor value, often a faulting address"],
  sstatus: ["0x100", "supervisor-visible status bits"],
  stvec: ["0x105", "supervisor trap-vector base and mode"],
  sscratch: ["0x140", "supervisor scratch register, conventionally used by trap entry code"],
  mepc: ["0x341", "saved machine trap PC"],
  mcause: ["0x342", "cause code and interrupt flag for the most recent machine trap"],
  mtval: ["0x343", "trap-specific machine value"],
  mstatus: ["0x300", "machine status and privilege/interrupt control bits"],
};
const CSR_BY_ID = Object.fromEntries(Object.entries(CSR_CONTEXT).map(([name, [id]]) => [Number(id), name]));
const CSR_NAME = "[a-z][a-z0-9_]*";
const REG = "(?:x(?:[0-9]|[12][0-9]|3[01])|zero|ra|sp|gp|tp|fp|t[0-6]|s(?:[0-9]|1[01])|a[0-7])";
const CSR_OPERATIONS = {
  csrr: { arity: 2, form: "read" },
  csrw: { arity: 2, form: "write-alias" },
  csrs: { arity: 2, form: "set-alias" },
  csrc: { arity: 2, form: "clear-alias" },
  csrwi: { arity: 2, form: "write-imm-alias" },
  csrsi: { arity: 2, form: "set-imm-alias" },
  csrci: { arity: 2, form: "clear-imm-alias" },
  csrrw: { arity: 3, form: "write" },
  csrrs: { arity: 3, form: "set" },
  csrrc: { arity: 3, form: "clear" },
  csrrwi: { arity: 3, form: "write-imm" },
  csrrsi: { arity: 3, form: "set-imm" },
  csrrci: { arity: 3, form: "clear-imm" },
};
function explainCsrInstruction(op, args) {
  const spec = CSR_OPERATIONS[op];
  if (!spec) return null;
  const parts = args.split(",").map((p) => p.trim());
  if (parts.length !== spec.arity || parts.some((p) => !p)) return null;
  const [first, second, third] = parts;
  let rd, csr, source, immediate, form = spec.form;
  if (form === "read") {
    if (!new RegExp(`^${REG}$`, "i").test(first)) return null;
    rd = first; csr = second;
  } else if (form.endsWith("-alias")) {
    csr = first; source = second;
    if (form.endsWith("imm-alias")) {
      if (!/^(?:0x[\da-f]+|\d+)$/i.test(source)) return null;
      immediate = Number(source);
    } else if (!new RegExp(`^${REG}$`, "i").test(source)) return null;
    form = form.replace("-alias", "");
  } else {
    rd = first; csr = second; source = third;
    if (!new RegExp(`^${REG}$`, "i").test(rd)) return null;
    if (form.endsWith("-imm")) {
      if (!/^(?:0x[\da-f]+|\d+)$/i.test(source)) return null;
      immediate = Number(source);
    } else if (!new RegExp(`^${REG}$`, "i").test(source)) return null;
  }
  let name = csr, id = null;
  if (/^(?:0x[\da-f]+|\d+)$/i.test(csr)) {
    id = Number(csr);
    if (!Number.isInteger(id) || id < 0 || id > 0xfff) return null;
    name = CSR_BY_ID[id] || null;
  } else if (!new RegExp(`^${CSR_NAME}$`, "i").test(csr)) return null;
  if (immediate !== undefined && (!Number.isInteger(immediate) || immediate < 0 || immediate > 31)) return null;
  const context = name ? CSR_CONTEXT[name.toLowerCase()] : null;
  const label = context ? `${name} (CSR ${context[0]})` : (id === null ? `${csr} (CSR name not identified)` : `${csr} (CSR 0x${id.toString(16)} unlisted)`);
  const contextNote = context ? ` ${name}: ${context[1]}.` : "";
  const accessCaveat = " CSR access can trap when privilege or implementation rules disallow it; this explanation does not claim an access succeeded.";
  if (form === "read") return `Interpretation: Reads ${name || csr}${rd.toLowerCase() === "x0" || rd.toLowerCase() === "zero" ? " and discards the result" : ` into ${rd}`} without changing it.${contextNote}${accessCaveat}`;
  if (form === "write") {
    const sourceIsZero = source.toLowerCase() === "x0" || source.toLowerCase() === "zero";
    return `Interpretation: Writes ${sourceIsZero ? "zero (the value of x0)" : `the value in ${source}`} to ${label}.${rd ? (rd.toLowerCase() === "x0" || rd.toLowerCase() === "zero" ? " The old CSR value is discarded and its read is suppressed." : ` The old CSR value is returned in ${rd}.`) : " The old CSR value is discarded and its read is suppressed."}${contextNote}${accessCaveat}`;
  }
  if (form === "write-imm") return `Interpretation: Writes the 5-bit zero-extended immediate ${immediate} to ${label}.${rd ? ` The old CSR value is returned in ${rd} unless rd is x0, which suppresses the CSR read.` : " The old CSR value is discarded and its read is suppressed."}${contextNote}${accessCaveat}`;
  const set = form === "set" || form === "set-imm";
  const mask = form.endsWith("-imm") ? `5-bit zero-extended immediate ${immediate}` : `value in ${source}`;
  const suppress = form.endsWith("-imm") ? immediate === 0 : source.toLowerCase() === "x0" || source.toLowerCase() === "zero";
  const readResult = !rd || rd.toLowerCase() === "x0" || rd.toLowerCase() === "zero" ? "discarding the read result" : `returning the value in ${rd}`;
  return `Interpretation: Reads ${label} (${readResult}) and ${set ? "sets" : "clears"} the bits selected by the ${mask}.${suppress ? " The CSR write is suppressed because the encoded mask is zero." : " The CSR write is requested; suppression depends on the encoded source being x0 or the immediate being zero, not on a source register's runtime value."}${contextNote}${accessCaveat}`;
}

export function explainInstruction(text) {
  const s = String(text || "").trim().replace(/\s+#.*$/, "").replace(/\s+/g, " ");
  const m = s.match(/^([a-z][a-z0-9.]*)\s*(.*?)$/i);
  if (!m) return null;
  const op = m[1].toLowerCase(), args = m[2].trim();
  const csrExplanation = explainCsrInstruction(op, args);
  if (csrExplanation) return csrExplanation;
  const regs = REG;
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
