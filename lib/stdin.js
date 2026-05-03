// Raw stdin reader — works on Windows PowerShell and Mac terminal.
//
// Why not readline: Node's readline.createInterface sets up a PTY-style
// terminal emulation layer. On Windows, PSReadLine intercepts keystrokes
// before they reach the child process, so the Deno process never sees them.
//
// Why Deno.stdin.read(): reads raw bytes directly from the OS file descriptor,
// bypassing any terminal emulation. Works identically on Windows and Unix.
//
// The module-level buffer is critical: Deno.stdin.read() may return multiple
// lines in one call (common when stdin is piped). Without buffering, bytes
// past the first \n would be silently discarded.

const encoder = new TextEncoder();
const decoder = new TextDecoder();

let _buf = ''; // unconsumed bytes from previous reads

// Write to stdout synchronously so prompts appear before read() blocks.
export function write(s) {
  Deno.stdout.writeSync(encoder.encode(s));
}

// Read one line from stdin. Handles both \n (Unix) and \r\n (Windows).
export async function readLine() {
  while (true) {
    // If buffer already contains a complete line, return it immediately
    // without another read — handles multi-line piped input correctly.
    const nl = _buf.indexOf('\n');
    if (nl !== -1) {
      const line = _buf.slice(0, nl).replace(/\r$/, ''); // strip trailing \r
      _buf = _buf.slice(nl + 1);
      return line;
    }

    // Need more data from the OS
    const raw = new Uint8Array(4096);
    const n = await Deno.stdin.read(raw);
    if (n === null) {
      // EOF (piped input exhausted) — flush whatever remains
      const line = _buf.replace(/\r$/, '');
      _buf = '';
      return line;
    }
    _buf += decoder.decode(raw.slice(0, n));
  }
}

// Print question then return a trimmed, lowercased line.
export async function ask(question) {
  write(question);
  const line = await readLine();
  return line.trim().toLowerCase();
}
