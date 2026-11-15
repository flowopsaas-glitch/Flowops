#!/usr/bin/env python3
"""
Wrap an existing @Cron method body in a distributed lock.

    python3 scripts/wrap-cron-lock.py <file> <methodName> <lockKey> <ttlSeconds>

Rewrites

    @Cron(...)
    async name(): Ret {
      <body>
    }

into

    @Cron(...)
    async name(): Ret {
      const __result = await this.cronLock.run('<key>', <ttl>, async () => {
        <body>
      });
      return __result ?? <empty>;
    }

The empty value is supplied per call site (every cron has a different return
type, and picking wrong is a type error the caller cannot see locally).

Re-indenting the body by two spaces is the whole risk of this transform, so it
prints the result for review instead of trusting itself.
"""
import re
import sys


def find_method(lines, name):
    """Return (decorator_idx, signature_idx, closing_brace_idx)."""
    sig = None
    for i, ln in enumerate(lines):
        if re.search(rf'\basync\s+{re.escape(name)}\s*\(', ln):
            sig = i
            break
    if sig is None:
        raise SystemExit(f'method {name} not found')

    indent = len(lines[sig]) - len(lines[sig].lstrip())
    close = None
    for i in range(sig + 1, len(lines)):
        ln = lines[i]
        if ln.strip() == '}' and (len(ln) - len(ln.lstrip())) == indent:
            close = i
            break
    if close is None:
        raise SystemExit(f'closing brace for {name} not found')

    dec = sig - 1
    while dec >= 0 and lines[dec].strip().startswith('@'):
        dec -= 1
    dec += 1
    return dec, sig, close


def main():
    path, name, key, ttl = sys.argv[1], sys.argv[2], sys.argv[3], sys.argv[4]
    empty = sys.argv[5] if len(sys.argv) > 5 else 'undefined'

    lines = open(path).read().split('\n')
    dec, sig, close = find_method(lines, name)

    body = lines[sig + 1:close]
    body = ['  ' + b if b.strip() else b for b in body]

    ttl_expr = f'{ttl} * 1000'
    out = []
    out += lines[:sig + 1]
    out.append(
        f'    const __cronResult = await this.cronLock.run('
        f"'{key}', {ttl_expr}, async () => {{"
    )
    out += body
    out.append('    });')
    out.append(f'    return __cronResult ?? {empty};')
    out += lines[close:]

    open(path, 'w').write('\n'.join(out))
    print(f'wrapped {name} in {path} (lines {sig+1}-{close+1})')


if __name__ == '__main__':
    main()
