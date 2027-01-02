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
      action: "Submit `echo hello`; xv6 runs it and stops at echo's entry. If no shell prompt is open, the check asks before restarting at a clean shell.",
      meaning: "A process is a running program with its own identity. The shell starts a child process to run echo; characters shown while you type are shell input, not echo's output.",
      rawLabel: "Process and stop details",
    },
    {
      stepId: "B2", chapter: 4, title: "The program asks the kernel to write five bytes",
      question: "What does echo ask the kernel to write, and where does it keep those bytes?",
      action: "Run echo to just before its real `write` system call; inspect the request registers and the bytes in the process's memory.",
      meaning: "A system call is a request from a user program to the kernel. `a7` selects write (16 here), `a0` is file descriptor 1 (the terminal), `a2` is the length 5, and `a1` points to the five bytes `hello` in the process's memory.",
      rawLabel: "Register and memory details",
    },
    {
      stepId: "B3a", chapter: 4, title: "The ecall crosses into supervisor mode",
      question: "What changes when the CPU executes the system-call instruction?",
      action: "Attempt the one instruction at echo's write `ecall`; inspect the CPU state at trap entry.",
      meaning: "The `ecall` instruction requests a system call. It does not finish as an ordinary instruction: the CPU records cause 8 and the instruction address in `scause` and `sepc`, switches from user mode to supervisor mode, and enters xv6's trap code.",
      rawLabel: "CPU and trap details",
    },
    {
      stepId: "B3b", chapter: 4, title: "xv6 saves the user's return address",
      question: "Where does xv6 save the interrupted program's state, and how does it move past the ecall?",
      action: "Continue from `uservec` until `usertrap` updates the saved return address in the trapframe.",
      meaning: "A trapframe is the memory record xv6 uses to resume a process. `usertrap` records the `ecall` address in `trapframe.epc` and adds 4, so a later return resumes after this 32-bit instruction. The values shown are from the selected guest stops, not an assumed uninterrupted trace.",
      rawLabel: "Trapframe and stop details",
    },
  ] },
  1: {
    title: "Programs use the operating-system interface", lessonId: "A",
    steps: [{
      stepId: "A6", title: "init opens the console and starts the shell",
      question: "Which observed system calls and output establish that init started the shell?",
      action: "Run xv6 to the shell prompt; check its serial-console output and init's recorded `open`, `fork`, and `exec` calls.",
      meaning: "The check looks for the shell prompt on xv6's UART (serial console) and records `init`'s observed `open`, `fork`, and `exec` calls. This is one example, not complete coverage of processes, files, or pipes.",
      rawLabel: "System-call, process, and console details",
    }],
  },
  2: {
    title: "A system call crosses a protection boundary", lessonId: "B",
    steps: [
      {
        stepId: "B1", title: "The shell starts a separate echo process",
        question: "Which process runs the requested program, distinct from the shell that accepted your command?",
        action: "Submit `echo hello`; xv6 runs it and stops at echo's entry. If no shell prompt is open, the check asks before restarting at a clean shell.",
        meaning: "The observed child identity distinguishes the running program from command input typed in the shell. This is one live example, not coverage of every protection mechanism.",
        rawLabel: "Process and stop details",
      },
      {
        stepId: "B2", title: "The program prepares a kernel request",
        question: "What request does echo place in syscall registers, and where are its five bytes?",
        action: "Run echo to just before its real `write` system call; inspect registers and the user-memory bytes.",
        meaning: "The check reads the request registers and bytes from the running process at the real call site, before the kernel handles the request.",
        rawLabel: "Register and memory details",
      },
    ],
  },
  3: {
    title: "Translate a lazy user address", lessonId: "C",
    steps: [
      {
        stepId: "C1", title: "A reserved page faults before it is mapped",
        question: "At the first store fault, what are the cause, address, process, and prior page-table entry (PTE)?",
        action: "Check the saved native-QEMU reference matches this kernel and disk, then run `usertests lazy_alloc` to its first store fault. If needed, the check asks before restarting at a clean shell.",
        meaning: "The saved reference is a fault captured by native QEMU from these same kernel and disk files. The live check also reads the process's prior page-table entry (PTE) without changing it; looking does not allocate the page. This is one page-fault example.",
        rawLabel: "Fault and page-table details",
      },
      {
        stepId: "C2", title: "The mapping is installed and the store is retried",
        question: "What changed in the mapping, and did the same process retry the original instruction?",
        action: "Continue through `vmfault`; inspect the new mapping and check that the same store instruction finishes.",
        meaning: "`vmfault` installs the missing page. The check compares the process and instruction before and after the fault, inspects the installed mapping, and verifies the original store instruction retired (finished).",
        rawLabel: "Mapping and retry details",
      },
    ],
  },
  5: {
    title: "Follow a received byte into the console driver", lessonId: "F5",
    steps: [
      {
        stepId: "F51", title: "A fresh newline reaches the UART interrupt handler",
        question: "What newly recorded evidence connects the newline to an interrupt and `uartintr`?",
        action: "After you confirm a reset, start a clean shell run, queue one newline, and stop when its UART (serial-console) receive interrupt reaches `uartintr`.",
        meaning: "The check links a newly recorded UART receive event for byte 10 (newline) with supervisor external interrupt cause 9 and `uartintr`, the handler xv6 calls for this received byte. It does not cover timer interrupts, polling, or the E1000 network device.",
        rawLabel: "UART receive and interrupt details",
      },
      {
        stepId: "F52", title: "The UART handler passes the byte to console input",
        question: "What byte does the live call into consoleintr receive?",
        action: "Continue from `uartintr` until it calls `consoleintr`; inspect the byte passed to the input handler.",
        meaning: "`consoleintr` handles bytes received for the console. At this call, its observed argument is newline (10). This walkthrough does not cover every device-driver path.",
        rawLabel: "Console input details",
      },
    ],
  },
  6: {
    title: "Observe the ticks lock around a critical section", lessonId: "F6",
    steps: [
      {
        stepId: "F61", title: "Acquire tickslock before updating ticks",
        question: "How does the `locked` field in `tickslock` (the lock protecting `ticks`) change across acquire, and does `ticks` increment while held?",
        action: "After you confirm a reset, start a clean shell run and read `ticks` and `tickslock` at three `clockintr` code locations identified from this build's source and disassembly.",
        meaning: "`tickslock` protects the shared tick counter. Read-only memory samples show its lock field as 0 before acquire, then 1 after acquire and after the tick update; the tick count rises by one across those named samples. This single-hart run shows no lock contention or multicore behavior.",
        rawLabel: "Lock and tick samples",
      },
      {
        stepId: "F62", title: "Release tickslock after the update",
        question: "After the same clockintr critical section, is tickslock unlocked without another tick increment?",
        action: "Continue from the tick update to the `release` return location identified from this build; read the lock and tick fields again.",
        meaning: "At the later sample, the lock field is 0 and the tick count matches the earlier held sample. These are two observations, not a claim about every moment between them or about competing harts.",
        rawLabel: "Release and final samples",
      },
    ],
  },
  7: {
    title: "Observe processes while the shell waits", lessonId: "D",
    steps: [{
      stepId: "D1", title: "Trace a real pipe command",
      question: "Which processes, pipe endpoints, and blocking-path stops are observed during `echo hello | wc`?",
      action: "Run `echo hello | wc`; inspect recorded processes, pipe endpoints, system calls, output, and blocking stops. If needed, the check asks before restarting at a clean shell.",
      meaning: "A pipe is a kernel-managed byte stream connecting processes. This check reports the process order and blocking stops it actually recorded; it does not invent missing events or cover all scheduling and locking behavior.",
      rawLabel: "Process, pipe, and blocking details",
    }],
  },
  8: {
    title: "Follow a file through the redo log", lessonId: "E",
    steps: [
      {
        stepId: "E1", title: "Observe completed log commits",
        question: "How do log data, nonempty header, home installation, and clearing relate for observed writes?",
        action: "Run `echo hello > note`; inspect completed redo-log writes recorded while it runs. If needed, the check asks before restarting at a clean shell.",
        meaning: "xv6's redo log records changed blocks before installing them at their home locations. The check separates recorded log data, commit-header, home-install, and header-clear writes. One shell command may span multiple transactions.",
        rawLabel: "Log and block details",
      },
      {
        stepId: "E2", title: "Check recovery on disposable branches",
        question: "What does xv6 recover on disk copies saved before and after a commit?",
        action: "Boot the saved before-commit and after-commit disk copies in xv6, then read `note` back.",
        meaning: "The check compares real reboot results: the before-commit copy keeps its prior home-block contents, while the after-commit copy recovers the committed log data. It checks the recorded transaction and file output, not every filesystem case.",
        rawLabel: "Recovery and disk details",
      },
    ],
  },
};
