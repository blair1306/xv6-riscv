#!/usr/bin/env python3
"""Extract source-fidelity metadata from target RISC-V ELF/DWARF files.

This module never uses host pointer sizes or hand-maintained line numbers.
All struct layouts, symbol addresses, and PC-to-line ranges come from the
compiled target binaries under a disposable build directory.
"""

from __future__ import annotations

import hashlib
import os
import re
import subprocess
from pathlib import Path

from elftools.elf.elffile import ELFFile
from elftools.elf.sections import SymbolTableSection


def norm_path(p: str) -> str:
    p = p.replace("\\", "/")
    while p.startswith("./"):
        p = p[2:]
    p = p.replace("/./", "/")
    return p


def sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def sha256_bytes(b: bytes) -> str:
    return hashlib.sha256(b).hexdigest()


def uleb(data, pos):
    val = 0
    shift = 0
    while pos < len(data):
        b = data[pos]
        pos += 1
        val |= (b & 0x7f) << shift
        if not (b & 0x80):
            break
        shift += 7
    return val, pos


def member_offset(attr):
    if attr is None:
        return None
    v = attr.value
    if isinstance(v, int):
        return v
    if isinstance(v, (list, tuple)):
        # DWARF expression: commonly DW_OP_plus_uconst (0x23), uleb.
        data = [int(x) & 0xff for x in v]
        pos = 0
        off = 0
        while pos < len(data):
            op = data[pos]
            pos += 1
            if op == 0x23:  # DW_OP_plus_uconst
                n, pos = uleb(data, pos)
                off += n
            elif op == 0x08:  # DW_OP_const1u
                off += data[pos]
                pos += 1
            elif op == 0x0a:  # DW_OP_const2u
                off += data[pos] | (data[pos + 1] << 8)
                pos += 2
            else:
                # Unsupported expression; stop rather than guess.
                break
        return off
    return None


class DwarfTypes:
    def __init__(self, dwarf):
        self.dwarf = dwarf
        self.cache = {}
        self._build_index()

    def _build_index(self):
        self.dies_by_tag = {}
        for cu in self.dwarf.iter_CUs():
            for die in cu.iter_DIEs():
                self.dies_by_tag.setdefault(die.tag, []).append((cu, die))

    def ref_die(self, die, attr_name):
        if attr_name not in die.attributes:
            return None
        try:
            return die.get_DIE_from_attribute(attr_name)
        except Exception:
            try:
                ref = die.attributes[attr_name].value
                cu = self._cu_of(die)
                return self._die_by_offset.get((cu.cu_offset, ref))
            except Exception:
                return None

    def _cu_of(self, die):
        return getattr(die, "cu", None) or getattr(die, "dwarf", None)

    def type_size(self, die, depth=0):
        if die is None or depth > 12:
            return 0
        key = (id(die), die.tag, tuple(sorted((k, str(v.value)) for k, v in die.attributes.items() if k in ("DW_AT_byte_size", "DW_AT_upper_bound", "DW_AT_count"))))
        if key in self.cache:
            return self.cache[key]
        size = 0
        if "DW_AT_byte_size" in die.attributes:
            try:
                size = int(die.attributes["DW_AT_byte_size"].value)
            except Exception:
                size = 0
        if size == 0:
            tag = die.tag
            if tag in ("DW_TAG_pointer_type", "DW_TAG_reference_type", "DW_TAG_rvalue_reference_type"):
                size = 8
            elif tag in ("DW_TAG_typedef", "DW_TAG_const_type", "DW_TAG_volatile_type", "DW_TAG_restrict_type"):
                size = self.type_size(self.ref_die(die, "DW_AT_type"), depth + 1)
            elif tag == "DW_TAG_array_type":
                count = 1
                children = list(die.iter_children())
                for ch in children:
                    if ch.tag == "DW_TAG_subrange_type":
                        if "DW_AT_count" in ch.attributes:
                            count = int(ch.attributes["DW_AT_count"].value)
                        elif "DW_AT_upper_bound" in ch.attributes:
                            count = int(ch.attributes["DW_AT_upper_bound"].value) + 1
                        else:
                            count = 0
                        break
                size = count * self.type_size(self.ref_die(die, "DW_AT_type"), depth + 1)
            elif tag in ("DW_TAG_structure_type", "DW_TAG_union_type", "DW_TAG_class_type"):
                if "DW_AT_byte_size" in die.attributes:
                    size = int(die.attributes["DW_AT_byte_size"].value)
            elif tag == "DW_TAG_enumeration_type":
                size = 4
            elif tag == "DW_TAG_base_type":
                # DW_AT_byte_size is normally present; fallback only.
                size = 4
        self.cache[key] = size
        return size

    def type_desc(self, die, depth=0):
        if die is None:
            return {"kind": "unknown", "size": 0}
        if depth > 8:
            return {"kind": "unknown", "size": self.type_size(die)}
        tag = die.tag
        name_attr = die.attributes.get("DW_AT_name")
        name = name_attr.value.decode("utf-8", "replace") if name_attr else None
        size = self.type_size(die)
        if tag in ("DW_TAG_pointer_type",):
            target = self.ref_die(die, "DW_AT_type")
            return {"kind": "pointer", "size": size, "to": self.type_desc(target, depth + 1) if target else None}
        if tag in ("DW_TAG_structure_type", "DW_TAG_union_type", "DW_TAG_class_type"):
            return {"kind": "union" if tag.endswith("union_type") else "struct", "name": name, "size": size}
        if tag == "DW_TAG_array_type":
            count = 0
            for ch in die.iter_children():
                if ch.tag == "DW_TAG_subrange_type":
                    if "DW_AT_count" in ch.attributes:
                        count = int(ch.attributes["DW_AT_count"].value)
                    elif "DW_AT_upper_bound" in ch.attributes:
                        count = int(ch.attributes["DW_AT_upper_bound"].value) + 1
                    break
            elem = self.ref_die(die, "DW_AT_type")
            return {"kind": "array", "size": size, "count": count, "element": self.type_desc(elem, depth + 1) if elem else None}
        if tag in ("DW_TAG_typedef", "DW_TAG_const_type", "DW_TAG_volatile_type", "DW_TAG_restrict_type"):
            target = self.ref_die(die, "DW_AT_type")
            desc = self.type_desc(target, depth + 1) if target else {"kind": "unknown", "size": size}
            if tag == "DW_TAG_typedef":
                desc.setdefault("typedef", name)
            return desc
        if tag == "DW_TAG_enumeration_type":
            return {"kind": "enum", "name": name, "size": size}
        if tag == "DW_TAG_base_type":
            enc = die.attributes.get("DW_AT_encoding")
            return {"kind": "base", "name": name, "size": size, "encoding": int(enc.value) if enc else None}
        return {"kind": tag or "unknown", "name": name, "size": size}


def extract_structs_and_enums(dwarf, symbols_by_die=None):
    dt = DwarfTypes(dwarf)
    # index DIEs by offset for ref fallback
    dies_by_offset = {}
    for cu in dwarf.iter_CUs():
        for die in cu.iter_DIEs():
            try:
                dies_by_offset[(cu.cu_offset, die.offset)] = die
            except Exception:
                pass

    def resolve_ref(die, attr):
        if attr not in die.attributes:
            return None
        try:
            return die.get_DIE_from_attribute(attr)
        except Exception:
            try:
                ref = die.attributes[attr].value
                cu = None
                # Find containing CU by offset range.
                off = die.offset
                for c, d in dies_by_offset.items():
                    pass
                return None
            except Exception:
                return None

    structs = {}
    enums = {}
    for cu in dwarf.iter_CUs():
        for die in cu.iter_DIEs():
            if die.tag in ("DW_TAG_structure_type", "DW_TAG_union_type"):
                nm = die.attributes.get("DW_AT_name")
                if not nm:
                    continue
                name = nm.value.decode("utf-8", "replace")
                if not name or name.startswith("_") or name.endswith("_type"):
                    continue
                try:
                    byte_size = int(die.attributes.get("DW_AT_byte_size", None).value)
                except Exception:
                    try:
                        byte_size = dt.type_size(die)
                    except Exception:
                        byte_size = 0
                if byte_size > 100000:
                    continue
                members = []
                for ch in die.iter_children():
                    if ch.tag != "DW_TAG_member":
                        continue
                    mn = ch.attributes.get("DW_AT_name")
                    if not mn:
                        continue
                    mname = mn.value.decode("utf-8", "replace")
                    loc = member_offset(ch.attributes.get("DW_AT_data_member_location"))
                    if loc is None and "DW_AT_data_bit_offset" in ch.attributes:
                        loc = int(ch.attributes["DW_AT_data_bit_offset"].value) // 8
                    tdie = resolve_ref(ch, "DW_AT_type")
                    msize = dt.type_size(tdie) if tdie else 0
                    try:
                        tdesc = dt.type_desc(tdie) if tdie else {"kind": "unknown", "size": 0}
                    except Exception:
                        tdesc = {"kind": "unknown", "size": msize}
                    members.append({
                        "name": mname,
                        "offset": loc if loc is not None else 0,
                        "size": msize,
                        "type": tdesc,
                    })
                if not members:
                    continue
                # Prefer the most complete definition if duplicates exist.
                prev = structs.get(name)
                if prev and len(prev.get("members", [])) > len(members):
                    continue
                structs[name] = {
                    "kind": "union" if die.tag == "DW_TAG_union_type" else "struct",
                    "name": name,
                    "size": byte_size,
                    "members": members,
                    "anon": bool(die.attributes.get("DW_AT_name") is None),
                }
            elif die.tag == "DW_TAG_enumeration_type":
                nm = die.attributes.get("DW_AT_name")
                if not nm:
                    continue
                name = nm.value.decode("utf-8", "replace")
                vals = {}
                for ch in die.iter_children():
                    if ch.tag == "DW_TAG_enumerator":
                        cn = ch.attributes.get("DW_AT_name")
                        cv = ch.attributes.get("DW_AT_const_value")
                        if cn and cv is not None:
                            vals[cn.value.decode()] = int(cv.value)
                if vals:
                    enums[name] = vals
            elif die.tag == "DW_TAG_variable" or die.tag == "DW_TAG_structure_type":
                pass

    # Useful anonymous structures referenced by global variables (e.g. disk).
    var_aliases = {}
    for cu in dwarf.iter_CUs():
        for die in cu.iter_DIEs():
            if die.tag == "DW_TAG_variable":
                nm = die.attributes.get("DW_AT_name")
                if not nm:
                    continue
                vname = nm.value.decode("utf-8", "replace")
                tdie = resolve_ref(die, "DW_AT_type")
                if tdie is not None and tdie.tag in ("DW_TAG_structure_type", "DW_TAG_union_type"):
                    tn = tdie.attributes.get("DW_AT_name")
                    if not tn:
                        # Build layout under a synthetic name.
                        try:
                            byte_size = dt.type_size(tdie)
                        except Exception:
                            byte_size = 0
                        if 0 < byte_size <= 100000:
                            members = []
                            for ch in tdie.iter_children():
                                if ch.tag != "DW_TAG_member":
                                    continue
                                mn = ch.attributes.get("DW_AT_name")
                                if not mn:
                                    continue
                                loc = member_offset(ch.attributes.get("DW_AT_data_member_location"))
                                ct = resolve_ref(ch, "DW_AT_type")
                                members.append({
                                    "name": mn.value.decode("utf-8", "replace"),
                                    "offset": loc if loc is not None else 0,
                                    "size": dt.type_size(ct) if ct else 0,
                                    "type": dt.type_desc(ct) if ct else {"kind": "unknown", "size": 0},
                                })
                            if members:
                                var_aliases[vname] = {
                                    "kind": "struct",
                                    "name": vname,
                                    "size": byte_size,
                                    "members": members,
                                    "anon_alias": True,
                                }
    for k, v in var_aliases.items():
        structs.setdefault("$" + k, v)
    return structs, enums


def extract_symbols(elf: ELFFile):
    syms = {}
    local_alias = {}
    for sec in elf.iter_sections():
        if not isinstance(sec, SymbolTableSection):
            continue
        for sym in sec.iter_symbols():
            name = sym.name
            if not name:
                continue
            info = {
                "name": name,
                "addr": int(sym.entry["st_value"]),
                "size": int(sym.entry["st_size"]),
                "type": sym.entry["st_info"]["type"],
                "bind": sym.entry["st_info"]["bind"],
                "shndx": int(sym.entry["st_shndx"]) if isinstance(sym.entry["st_shndx"], int) else None,
            }
            # Keep global/weak definitions over local ones; retain one local alias.
            if name in syms and syms[name].get("bind") in ("STB_GLOBAL", "STB_WEAK") and info["bind"] == "STB_LOCAL":
                local_alias.setdefault(name, []).append(info)
                continue
            if name in syms and syms[name].get("bind") == "STB_LOCAL" and info["bind"] in ("STB_GLOBAL", "STB_WEAK"):
                local_alias.setdefault(name, []).append(syms[name])
            syms[name] = info
    return syms


def extract_line_ranges(elf: ELFFile, sources: dict):
    dwarf = elf.get_dwarf_info()
    ranges = []
    files_seen = set()

    def resolve_file(fe, dirs, cu_name):
        raw = fe.name.decode("utf-8", "replace") if isinstance(fe.name, bytes) else str(fe.name)
        raw = raw.replace("\\", "/")
        idx = getattr(fe, "dir_index", 0)
        cands = []
        if idx and 0 <= idx - 1 < len(dirs):
            d = dirs[idx - 1].decode("utf-8", "replace") if isinstance(dirs[idx - 1], bytes) else str(dirs[idx - 1])
            cands.append(norm_path(d + "/" + raw))
        cands.append(norm_path(raw))
        if "/" not in raw:
            base = raw
            for k in sources:
                if k.endswith("/" + base):
                    cands.append(k)
            cu_dir = os.path.dirname(cu_name) if cu_name else ""
            if cu_dir:
                cands.append(norm_path(cu_dir + "/" + raw))
        # Prefer a path that exists in the matching source snapshot.
        for c in cands:
            if c in sources:
                return c
        for c in cands:
            base = os.path.basename(c)
            for k in sources:
                if k.endswith("/" + base):
                    return k
        return cands[0] if cands else raw

    for cu in dwarf.iter_CUs():
        lp = dwarf.line_program_for_CU(cu)
        if lp is None:
            continue
        top = cu.get_top_DIE()
        cu_name = ""
        if "DW_AT_name" in top.attributes:
            try:
                cu_name = top.attributes["DW_AT_name"].value.decode("utf-8", "replace")
            except Exception:
                cu_name = ""
        dirs = [d for d in lp["include_directory"]]
        file_entries = lp["file_entry"]
        entries = lp.get_entries()
        seq = []
        seen_in_seq = {}

        def flush(end_addr):
            nonlocal seen_in_seq
            if not seen_in_seq:
                return
            # Collapse multiple views at the same address; keep last.
            uniq = sorted(seen_in_seq.items(), key=lambda kv: kv[0])
            seen_in_seq = {}
            for i, (addr, (path, line)) in enumerate(uniq):
                nxt = uniq[i + 1][0] if i + 1 < len(uniq) else end_addr
                if nxt <= addr or line <= 0:
                    continue
                if ranges and ranges[-1]["end"] == addr and ranges[-1]["file"] == path and ranges[-1]["line"] == line:
                    ranges[-1]["end"] = nxt
                else:
                    ranges.append({"start": addr, "end": nxt, "file": path, "line": line})

        for ent in entries:
            st = ent.state
            if st is None:
                continue
            if st.end_sequence:
                flush(st.address)
                continue
            addr = st.address
            if st.file is None or st.file < 1 or st.file > len(file_entries):
                continue
            fe = file_entries[st.file - 1]
            path = resolve_file(fe, dirs, cu_name)
            files_seen.add(path)
            line = int(st.line or 0)
            seen_in_seq[addr] = (path, line)
    ranges.sort(key=lambda r: (r["start"], r["end"], r["file"], r["line"]))
    return ranges, sorted(files_seen)


def extract_image(path: Path, sources: dict, kind: str):
    with open(path, "rb") as f:
        elf = ELFFile(f)
        entry = int(elf.header["e_entry"])
        segments = []
        for seg in elf.iter_segments():
            if seg["p_type"] != "PT_LOAD":
                continue
            segments.append({
                "vaddr": int(seg["p_vaddr"]),
                "paddr": int(seg["p_paddr"]),
                "filesz": int(seg["p_filesz"]),
                "memsz": int(seg["p_memsz"]),
                "flags": int(seg["p_flags"]),
                "offset": int(seg["p_offset"]),
            })
        symbols = extract_symbols(elf)
        ranges, files_seen = extract_line_ranges(elf, sources)
        structs, enums = extract_structs_and_enums(elf.get_dwarf_info())
        return {
            "kind": kind,
            "entry": entry,
            "segments": segments,
            "symbols": symbols,
            "line_ranges": ranges,
            "line_files": files_seen,
            "structs": structs,
            "enums": enums,
            "digest": sha256_file(path),
            "size": path.stat().st_size,
        }


def extract_syscall_numbers(path: Path):
    nums = {}
    names = {}
    if not path.exists():
        return {}
    for line in path.read_text().splitlines():
        m = re.match(r"\s*#define\s+SYS_(\w+)\s+(\d+)", line)
        if m:
            n = int(m.group(2))
            names[str(n)] = m.group(1)
            nums[m.group(1)] = n
    return names


def collect_sources(repo: Path):
    sources = {}
    for sub in ("kernel", "user", "mkfs"):
        d = repo / sub
        if not d.is_dir():
            continue
        for p in sorted(d.iterdir()):
            if p.suffix in (".c", ".h", ".S", ".s", ".pl", ".ld"):
                sources[f"{sub}/{p.name}"] = p.read_text(errors="replace")
    return sources


def extract_kernel_bin(elf_path: Path, out_path: Path):
    """Write a flat loaded image starting at the lowest LOAD paddr."""
    with open(elf_path, "rb") as f:
        elf = ELFFile(f)
        load_segs = [s for s in elf.iter_segments() if s["p_type"] == "PT_LOAD"]
        base = min(int(s["p_paddr"]) for s in load_segs)
        top = max(int(s["p_paddr"]) + int(s["p_memsz"]) for s in load_segs)
        img = bytearray(top - base)
        for s in load_segs:
            off = int(s["p_paddr"]) - base
            data = s.data()
            img[off:off + len(data)] = data
        out_path.write_bytes(bytes(img))
        return base, top - base


def extract_disasm(elf_path: Path, objdump: str):
    """Parse objdump text into addr -> [bytesHex, asmText, targetHex?]."""
    out = {}
    p = subprocess.run([objdump, "-d", str(elf_path)], stdout=subprocess.PIPE,
                       stderr=subprocess.DEVNULL, text=True)
    line_re = re.compile(r"^\s*([0-9a-fA-F]+):\s+([0-9a-fA-F]+)\s+(.*)$")
    for line in p.stdout.splitlines():
        m = line_re.match(line)
        if not m:
            continue
        addr = int(m.group(1), 16)
        raw = m.group(2).lower()
        asm = re.sub(r"\s+", " ", m.group(3).strip())
        # Cut trailing comments other than symbol annotations we want to keep.
        entry = [raw, asm]
        tm = re.search(r"\b([0-9a-f]{8,16})\s*<[^>]+>", asm)
        if tm:
            entry.append("0x" + tm.group(1).lstrip("0").rjust(1, "0"))
        out["0x%x" % addr] = entry
    return out
