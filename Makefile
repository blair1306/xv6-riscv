K=kernel
U=user

# Out-of-tree build directory. Set O=/tmp/... to build outside the source tree.
# Defaults to . (in-tree) for backwards compatibility.
ifeq ($(O),)
O = .
endif
srctree := $(CURDIR)
objtree := $(O)

# Default target: build everything out of tree.
all: $(O)/kernel/kernel $(O)/fs.img

# Ensure output directories exist.
$(shell mkdir -p $(objtree)/kernel $(objtree)/user $(objtree)/mkfs)

OBJS = \
  $(O)/kernel/entry.o \
  $(O)/kernel/start.o \
  $(O)/kernel/console.o \
  $(O)/kernel/printk.o \
  $(O)/kernel/uart.o \
  $(O)/kernel/kalloc.o \
  $(O)/kernel/spinlock.o \
  $(O)/kernel/string.o \
  $(O)/kernel/main.o \
  $(O)/kernel/vm.o \
  $(O)/kernel/proc.o \
  $(O)/kernel/swtch.o \
  $(O)/kernel/trampoline.o \
  $(O)/kernel/trap.o \
  $(O)/kernel/syscall.o \
  $(O)/kernel/sysproc.o \
  $(O)/kernel/bio.o \
  $(O)/kernel/fs.o \
  $(O)/kernel/log.o \
  $(O)/kernel/sleeplock.o \
  $(O)/kernel/file.o \
  $(O)/kernel/pipe.o \
  $(O)/kernel/exec.o \
  $(O)/kernel/sysfile.o \
  $(O)/kernel/kernelvec.o \
  $(O)/kernel/plic.o \
  $(O)/kernel/virtio_disk.o

# riscv64-unknown-elf- or riscv64-linux-gnu-
# perhaps in /opt/riscv/bin
#TOOLPREFIX =

# Try to infer the correct TOOLPREFIX if not set
ifndef TOOLPREFIX
TOOLPREFIX := $(shell if riscv64-unknown-elf-objdump -i 2>&1 | grep 'elf64-big' >/dev/null 2>&1; \
	then echo 'riscv64-unknown-elf-'; \
	elif riscv64-elf-objdump -i 2>&1 | grep 'elf64-big' >/dev/null 2>&1; \
	then echo 'riscv64-elf-'; \
	elif riscv64-none-elf-objdump -i 2>&1 | grep 'elf64-big' >/dev/null 2>&1; \
	then echo 'riscv64-none-elf-'; \
	elif riscv64-linux-gnu-objdump -i 2>&1 | grep 'elf64-big' >/dev/null 2>&1; \
	then echo 'riscv64-linux-gnu-'; \
	elif riscv64-unknown-linux-gnu-objdump -i 2>&1 | grep 'elf64-big' >/dev/null 2>&1; \
	then echo 'riscv64-unknown-linux-gnu-'; \
	else echo "***" 1>&2; \
	echo "*** Error: Couldn't find a riscv64 version of GCC/binutils." 1>&2; \
	echo "*** To turn off this error, run 'gmake TOOLPREFIX= ...'." 1>&2; \
	echo "***" 1>&2; exit 1; fi)
endif

QEMU = qemu-system-riscv64
MIN_QEMU_VERSION = 7.2

CC = $(TOOLPREFIX)gcc
LD = $(TOOLPREFIX)ld
OBJCOPY = $(TOOLPREFIX)objcopy
OBJDUMP = $(TOOLPREFIX)objdump

# Deterministic builds.
DETFLAGS = -ffile-prefix-map=$(CURDIR)=/xv6-src -ffile-prefix-map=$(abspath $(objtree))=/xv6-build

CFLAGS = -Wall -Werror -Wno-unknown-attributes -O -fno-omit-frame-pointer -ggdb -gdwarf-2
CFLAGS += $(DETFLAGS)
CFLAGS += -march=rv64gc
CFLAGS += -std=gnu99
CFLAGS += -MD
CFLAGS += -mcmodel=medany
CFLAGS += -ffreestanding
CFLAGS += -fno-common -nostdlib
CFLAGS += -fno-delete-null-pointer-checks
CFLAGS += -fno-builtin-strncpy -fno-builtin-strncmp -fno-builtin-strlen -fno-builtin-memset
CFLAGS += -fno-builtin-memmove -fno-builtin-memcmp -fno-builtin-log -fno-builtin-bzero
CFLAGS += -fno-builtin-strchr -fno-builtin-exit -fno-builtin-malloc -fno-builtin-putc
CFLAGS += -fno-builtin-free
CFLAGS += -fno-builtin-memcpy -Wno-main
CFLAGS += -fno-builtin-printf -fno-builtin-fprintf -fno-builtin-vprintf
CFLAGS += -I$(srctree)
CFLAGS += $(shell $(CC) -fno-stack-protector -E -x c /dev/null >/dev/null 2>&1 && echo -fno-stack-protector)

# Disable PIE when possible (for Ubuntu 16.10 toolchain)
ifneq ($(shell $(CC) -dumpspecs 2>/dev/null | grep -e '[^f]no-pie'),)
CFLAGS += -fno-pie -no-pie
endif
ifneq ($(shell $(CC) -dumpspecs 2>/dev/null | grep -e '[^f]nopie'),)
CFLAGS += -fno-pie -nopie
endif

LDFLAGS = -z max-page-size=4096

$(O)/kernel/kernel: $(OBJS) $(srctree)/kernel/kernel.ld
	$(LD) $(LDFLAGS) -L$(O) -T $(srctree)/kernel/kernel.ld -o $@ $(OBJS)
	$(OBJDUMP) -S $@ > $(O)/kernel/kernel.asm
	$(OBJDUMP) -t $@ | sed '1,/SYMBOL TABLE/d; s/ .* / /; /^$$/d' > $(O)/kernel/kernel.sym

$(O)/kernel/%.o: $(srctree)/kernel/%.S
	$(CC) -march=rv64gc -g $(DETFLAGS) -c -o $@ $<

$(O)/kernel/%.o: $(srctree)/kernel/%.c
	$(CC) $(CFLAGS) -c -o $@ $<

$(O)/user/%.o: $(srctree)/user/%.c
	$(CC) $(CFLAGS) -c -o $@ $<

$(O)/user/%.o: $(srctree)/user/%.S
	$(CC) -march=rv64gc -g $(DETFLAGS) -c -o $@ $<

tags: $(OBJS)
	etags $(srctree)/kernel/*.S $(srctree)/kernel/*.c

ULIB = $(O)/user/ulib.o $(O)/user/usys.o $(O)/user/printf.o $(O)/user/umalloc.o

$(O)/user/_%: $(O)/user/%.o $(ULIB) $(srctree)/user/user.ld
	$(LD) $(LDFLAGS) -T $(srctree)/user/user.ld -o $@ $< $(ULIB)
	$(OBJDUMP) -S $@ > $(O)/user/$*.asm
	$(OBJDUMP) -t $@ | sed '1,/SYMBOL TABLE/d; s/ .* / /; /^$$/d' > $(O)/user/$*.sym

$(O)/user/usys.S : $(srctree)/user/usys.pl
	perl $(srctree)/user/usys.pl > $@

$(O)/user/usys.o : $(O)/user/usys.S
	$(CC) $(CFLAGS) -c -o $@ $<

$(O)/user/_forktest: $(O)/user/forktest.o $(ULIB)
	# forktest has less library code linked in - needs to be small
	# in order to be able to max out the proc table.
	$(LD) $(LDFLAGS) -N -e main -Ttext 0 -o $@ $(O)/user/forktest.o $(ULIB)
	$(OBJDUMP) -S $@ > $(O)/user/forktest.asm

mkfs: $(O)/mkfs/mkfs

$(O)/mkfs/mkfs: $(srctree)/mkfs/mkfs.c $(srctree)/kernel/fs.h $(srctree)/kernel/param.h
	gcc -Wno-unknown-attributes -I$(srctree) -o $@ $(srctree)/mkfs/mkfs.c

# Prevent deletion of intermediate files, e.g. cat.o, after first build, so
# that disk image changes after first build are persistent until clean.  More
# details:
# http://www.gnu.org/software/make/manual/html_node/Chained-Rules.html
.PRECIOUS: $(O)/%.o

UPROGS=\
	$(O)/user/_cat\
	$(O)/user/_echo\
	$(O)/user/_forktest\
	$(O)/user/_grep\
	$(O)/user/_init\
	$(O)/user/_kill\
	$(O)/user/_ln\
	$(O)/user/_ls\
	$(O)/user/_mkdir\
	$(O)/user/_rm\
	$(O)/user/_sh\
	$(O)/user/_stressfs\
	$(O)/user/_usertests\
	$(O)/user/_grind\
	$(O)/user/_wc\
	$(O)/user/_zombie\
	$(O)/user/_logstress\
	$(O)/user/_forphan\
	$(O)/user/_dorphan\
	$(O)/user/_sync\

$(O)/fs.img: $(O)/mkfs/mkfs $(srctree)/README $(UPROGS)
	$(O)/mkfs/mkfs $@ $(srctree)/README $(UPROGS)

-include $(O)/kernel/*.d $(O)/user/*.d

clean: 
	rm -f *.tex *.dvi *.idx *.aux *.log *.ind *.ilg \
	$(O)/kernel/*.o $(O)/kernel/*.d $(O)/kernel/*.asm $(O)/kernel/*.sym \
	$(O)/user/*.o $(O)/user/*.d $(O)/user/*.asm $(O)/user/*.sym \
	$(O)/mkfs/*.o $(O)/mkfs/*.d \
	$(O)/kernel/kernel $(O)/fs.img \
	$(O)/mkfs/mkfs $(O)/.gdbinit \
        $(O)/user/usys.S \
	$(UPROGS)

# try to generate a unique GDB port
GDBPORT = $(shell expr `id -u` % 5000 + 25000)
# QEMU's gdb stub command line changed in 0.11
QEMUGDB = $(shell if $(QEMU) -help | grep -q '^-gdb'; \
	then echo "-gdb tcp::$(GDBPORT)"; \
	else echo "-s -p $(GDBPORT)"; fi)
ifndef CPUS
CPUS := 3
endif

QEMUOPTS = -machine virt -bios none -kernel $(O)/kernel/kernel -m 128M -smp $(CPUS) -nographic
QEMUOPTS += -global virtio-mmio.force-legacy=false
QEMUOPTS += -drive file=$(O)/fs.img,if=none,format=raw,id=x0
QEMUOPTS += -device virtio-blk-device,drive=x0,bus=virtio-mmio-bus.0

qemu: check-qemu-version $(O)/kernel/kernel $(O)/fs.img
	$(QEMU) $(QEMUOPTS)

$(O)/.gdbinit: $(srctree)/.gdbinit.tmpl-riscv
	sed "s/:1234/:$(GDBPORT)/" < $^ > $@

qemu-gdb: $(O)/kernel/kernel $(O)/.gdbinit $(O)/fs.img
	@echo "*** Now run 'gdb' in another window." 1>&2
	$(QEMU) $(QEMUOPTS) -S $(QEMUGDB)

print-gdbport:
	@echo $(GDBPORT)

QEMU_VERSION := $(shell $(QEMU) --version | head -n 1 | sed -E 's/^QEMU emulator version ([0-9]+\.[0-9]+)\..*/\1/')
check-qemu-version:
	@if [ "$(shell echo "$(QEMU_VERSION) >= $(MIN_QEMU_VERSION)" | bc)" -eq 0 ]; then \
		echo "ERROR: Need qemu version >= $(MIN_QEMU_VERSION)"; \
		exit 1; \
	fi

.PHONY: fmt
fmt:
	clang-format -i $(wildcard $(srctree)/kernel/*.[ch] $(srctree)/user/*.[ch] $(srctree)/mkfs/*.c)
