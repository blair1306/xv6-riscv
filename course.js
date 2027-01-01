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

export const LIVE_WALKTHROUGH = {
  lessonId: "B",
  steps: [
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
  ],
};
