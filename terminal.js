// Terminal formatting is intentionally separate from the worker's raw UART
// byte history. Guest output is rendered as inert text only.
export class TerminalText {
  constructor(maxChars = 200000) {
    this.maxChars = maxChars;
    this.chars = [];
    this.dirty = true;
  }
  feedBytes(bytes) {
    for (const b of bytes) this.feedByte(b);
    this.dirty = true;
  }
  feedByte(b) {
    if (b === 0x08) {
      if (this.chars.length && this.chars[this.chars.length - 1] !== "\n") this.chars.pop();
      return;
    }
    if (b === 0x0d) {
      // xv6 console output uses LF; treat a bare CR as a line return only
      // if not part of CRLF. Keep it inert by ignoring here.
      return;
    }
    if (b === 0x09) { this.chars.push("\t"); return; }
    if (b === 0x0a) { this.chars.push("\n"); return; }
    if (b < 0x20 || b === 0x7f) {
      this.chars.push(" ");
      return;
    }
    if (b >= 0x80) {
      // Render high bytes as U+FFFD-friendly latin1 escape rather than
      // injecting raw control sequences into the DOM.
      this.chars.push(String.fromCharCode(b));
      return;
    }
    this.chars.push(String.fromCharCode(b));
    if (this.chars.length > this.maxChars) this.chars.splice(0, this.chars.length - this.maxChars);
  }
  reset() { this.chars = []; this.dirty = true; }
  text() { return this.chars.join(""); }
  render(el) {
    if (!this.dirty) return;
    el.textContent = this.text();
    el.scrollTop = el.scrollHeight;
    this.dirty = false;
  }
}
