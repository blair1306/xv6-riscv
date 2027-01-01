// Course Companion sources for MIT 6.S081, Fall 2020. Chapter order and
// titles match the course's August 31, 2020 xv6 book (RISC-V rev. 1).
export const COURSE_EDITION = {
  name: "MIT 6.S081 · Fall 2020",
  book: "xv6: a simple, Unix-like teaching operating system — RISC-V rev. 1 (August 31, 2020)",
  courseUrl: "https://pdos.csail.mit.edu/6.S081/2020/",
  bookUrl: "https://pdos.csail.mit.edu/6.S081/2020/xv6/book-riscv-rev1.pdf",
};

export const BOOK_CHAPTERS = [
  { number: 1, title: "Operating system interfaces", pages: "9–20", goal: "See how processes, memory, files, and pipes form the interface programs use." },
  { number: 2, title: "Operating system organization", pages: "21–26", goal: "Understand how system calls cross from an application into a protected kernel." },
  { number: 3, title: "Page tables", pages: "27–40", goal: "Follow how virtual addresses are translated and how address spaces isolate processes." },
  { number: 4, title: "Traps and system calls", pages: "41–48", goal: "Trace an ecall, exception, or interrupt into the kernel and back." },
  { number: 5, title: "Interrupts and device drivers", pages: "49–54", goal: "Connect device events and interrupt handlers to driver code." },
  { number: 6, title: "Locking", pages: "55–66", goal: "Reason about shared state, races, and the locks that protect it." },
  { number: 7, title: "Scheduling", pages: "67–84", goal: "Follow context switches, sleep and wakeup, and process scheduling." },
  { number: 8, title: "File system", pages: "85–96", goal: "Understand files, directories, caching, logging, and persistent storage." },
];

export const OFFICIAL_LABS = [
  { id: "syscall", title: "System calls", chapter: 4, url: "https://pdos.csail.mit.edu/6.S081/2020/labs/syscall.html", topic: "Add and trace system calls." },
  { id: "pgtbl", title: "Page tables", chapter: 3, url: "https://pdos.csail.mit.edu/6.S081/2020/labs/pgtbl.html", topic: "Explore and modify virtual-memory mappings." },
  { id: "traps", title: "Traps", chapter: 4, url: "https://pdos.csail.mit.edu/6.S081/2020/labs/traps.html", topic: "Work with trap entry, return, and user-level alarm handling." },
  { id: "cow", title: "Copy-on-write fork", chapter: 3, url: "https://pdos.csail.mit.edu/6.S081/2020/labs/cow.html", topic: "Share pages after fork and copy on a write fault." },
  { id: "lock", title: "Locks", chapter: 6, url: "https://pdos.csail.mit.edu/6.S081/2020/labs/lock.html", topic: "Reduce contention in kernel data structures." },
  { id: "net", title: "Network driver", chapter: 5, url: "https://pdos.csail.mit.edu/6.S081/2020/labs/net.html", topic: "Implement the E1000 network driver." },
  { id: "fs", title: "File system", chapter: 8, url: "https://pdos.csail.mit.edu/6.S081/2020/labs/fs.html", topic: "Extend xv6's file-system implementation." },
  { id: "mmap", title: "mmap", chapter: 3, url: "https://pdos.csail.mit.edu/6.S081/2020/labs/mmap.html", topic: "Implement file-backed memory mappings." },
  { id: "thread", title: "Multithreading", chapter: 7, url: "https://pdos.csail.mit.edu/6.S081/2020/labs/thread.html", topic: "Build a user-level thread package." },
];

export const COURSE_WALKTHROUGHS = {
  4: { title: "Live walkthrough · system calls and traps", lessonId: "B", steps: [
    {
      stepId: "B1", chapter: 4, title: "The shell starts a separate echo program",
      question: "After you ask the shell to run `echo hello`, which process is poised to print the word?",
      action: "Use the live action to submit `echo hello` and stop at echo's entry.",
      meaning: "A process is a running program with its own identity. The shell starts a child process and that child runs the echo program; characters echoed while typing are not the program's output.",
      rawLabel: "Raw process and stop evidence",
    },
    {
      stepId: "B2", chapter: 4, title: "The program asks the kernel to write five bytes",
      question: "What does echo ask the kernel to write, and where does it keep those bytes?",
      action: "Stop immediately before echo's real write ecall and inspect its arguments and memory.",
      meaning: "A system call is a request from a user program to the kernel. `a7` selects write (16 here), `a0` is file descriptor 1 (the terminal), `a2` is the length 5, and `a1` points to the five bytes `hello` in the process's memory.",
      rawLabel: "Raw registers, address, and memory evidence",
    },
    {
      stepId: "B3a", chapter: 4, title: "The ecall crosses into supervisor mode",
      question: "What changes when the CPU executes the system-call instruction?",
      action: "Attempt exactly one real guest instruction at the write ecall.",
      meaning: "The `ecall` does not finish as an ordinary instruction. The CPU records cause 8 and the ecall address in `scause` and `sepc`, switches from user mode to supervisor mode, and transfers control to xv6's trap entry.",
      rawLabel: "Raw CPU trap evidence",
    },
    {
      stepId: "B3b", chapter: 4, title: "xv6 saves the user's return address",
      question: "Where does xv6 save the interrupted program's state, and how does it move past the ecall?",
      action: "Continue the existing bounded action through uservec to usertrap's saved-epc update.",
      meaning: "The trampoline saves user registers in a trapframe (a memory record used to resume the process). `usertrap` records the ecall address in `trapframe.epc` and adds 4, so a later return resumes after the 32-bit ecall. These are observed guest stops, not a guessed trace.",
      rawLabel: "Raw trapframe and stop evidence",
    },
  ] },
  1: {
    title: "Programs use the operating-system interface", lessonId: "A",
    steps: [{
      stepId: "A6", title: "init opens the console and starts the shell",
      question: "Which observed system calls and output establish that init started the shell?",
      action: "Run the real guest to its UART shell prompt and inspect the recorded calls.",
      meaning: "The predicate checks guest UART output and observed open, fork, and exec. This is one interface example, not complete coverage of processes, files, or pipes.",
      rawLabel: "Raw syscalls, process, and UART evidence",
    }],
  },
  2: {
    title: "A system call crosses a protection boundary", lessonId: "B",
    steps: [
      {
        stepId: "B1", title: "The shell starts a separate echo process",
        question: "Which process runs the requested program, distinct from the shell that accepted your command?",
        action: "Submit `echo hello` and stop at the real echo program entry.",
        meaning: "Observed child identity distinguishes execution from command input. This is a live example, not coverage of every protection mechanism.",
        rawLabel: "Raw process and stop evidence",
      },
      {
        stepId: "B2", title: "The program prepares a kernel request",
        question: "What request does echo place in syscall registers, and where are its five bytes?",
        action: "Stop at the real write ecall and inspect registers and user memory.",
        meaning: "Registers and bytes are read at a real guest stop before the kernel handles the request.",
        rawLabel: "Raw registers, address, and memory evidence",
      },
    ],
  },
  3: {
    title: "Translate a lazy user address", lessonId: "C",
    steps: [
      {
        stepId: "C1", title: "A reserved page faults before it is mapped",
        question: "At the verified store, what are the fault cause, address, process, and prior PTE?",
        action: "Verify the native fixture, then run real usertests lazy_alloc to its first store fault.",
        meaning: "The predicate checks a digest-verified native fixture and read-only pre-fault walk. Inspection does not allocate the page; this is not coverage of all page-table behavior.",
        rawLabel: "Raw fault and page-walk evidence",
      },
      {
        stepId: "C2", title: "The mapping is installed and the store is retried",
        question: "What changed in the mapping, and did the same process retry the original instruction?",
        action: "Continue through vmfault, inspect the mapping, and retire the original store.",
        meaning: "The predicate requires matching process, PC, registers, a valid mapping, and a retired retry.",
        rawLabel: "Raw mapping and retry evidence",
      },
    ],
  },
  5: {
    title: "Follow a received byte into the console driver", lessonId: "F5",
    steps: [
      {
        stepId: "F51", title: "A fresh newline reaches the UART interrupt handler",
        question: "What fresh guest evidence ties the newline to a supervisor external interrupt and uartintr?",
        action: "Queue one newline at the shell and stop at the real UART receive handler.",
        meaning: "A new UART_RX event with byte 10 and an observed supervisor external interrupt (cause 9) establish this receive path. No claim is made about timer interrupts, polling, or E1000.",
        rawLabel: "Raw UART receive and trap evidence",
      },
      {
        stepId: "F52", title: "The UART handler passes the byte to console input",
        question: "What byte does the live call into consoleintr receive?",
        action: "Continue from the UART handler to the real console input handler.",
        meaning: "The observed consoleintr argument is newline (10) at this stop. This walkthrough does not claim complete device-driver coverage.",
        rawLabel: "Raw console handler evidence",
      },
    ],
  },
  6: {
    title: "Observe the ticks lock around a critical section", lessonId: "F6",
    steps: [
      {
        stepId: "F61", title: "Acquire tickslock before updating ticks",
        question: "How does the observed lock field change across acquire, and does ticks increment while held?",
        action: "Confirm a clean guest boot, then resolve clockintr stops from this build's source, symbols, and disassembly.",
        meaning: "Read-only physical-memory samples show the lock transition 0→1→1 and ticks increasing by one while held. This is a single-hart observation, not lock contention or multicore behavior.",
        rawLabel: "Raw disassembly-bound lock and tick samples",
      },
      {
        stepId: "F62", title: "Release tickslock after the update",
        question: "After the same clockintr critical section, is tickslock unlocked without another tick increment?",
        action: "Continue to the resolved return from release and re-inspect the fields.",
        meaning: "The final observed lock value is 0 and the tick count is unchanged from the held sample. No claim about competing harts is made.",
        rawLabel: "Raw release and final field samples",
      },
    ],
  },
  7: {
    title: "Observe processes while the shell waits", lessonId: "D",
    steps: [{
      stepId: "D1", title: "Trace a real pipe command",
      question: "Which processes, pipe endpoints, and blocking-path stops are observed during `echo hello | wc`?",
      action: "Run the real pipeline and inspect its observed process and syscall sequence.",
      meaning: "The predicate accepts legal process order and does not infer missing blocking events. This does not cover locks or all scheduling behavior.",
      rawLabel: "Raw process, syscall, pipe, and blocking evidence",
    }],
  },
  8: {
    title: "Follow a file through the redo log", lessonId: "E",
    steps: [
      {
        stepId: "E1", title: "Observe completed log commits",
        question: "How do log data, nonempty header, home installation, and clearing relate for observed writes?",
        action: "Run `echo hello > note` and capture bounded completed commit evidence.",
        meaning: "The predicate distinguishes cached, logged, and durable bytes. The command may span transactions; no single-transaction claim is made.",
        rawLabel: "Raw transaction and block evidence",
      },
      {
        stepId: "E2", title: "Check recovery on disposable branches",
        question: "Do before-commit and after-commit branches recover the observed transaction differently?",
        action: "Reboot real guest disk branches and read back the file.",
        meaning: "The predicate verifies real recovery and cat output. This is bounded evidence, not a complete filesystem audit.",
        rawLabel: "Raw recovery branch evidence",
      },
    ],
  },
};
