#!/usr/bin/env python3
"""
Wrap bare `this.prisma.<model>.<op>(...)` calls in `withTenant(companyId, ...)`.

A hand-edit is safer than a script when the transformation changes what the
code MEANS. This one does not: it wraps an existing call in a tenant context
and changes nothing else. It is still verified three ways afterwards — tsc,
the module's own tests, and the tenant-scope audit — because a script that
moves code around can be wrong in ways that are quiet.

Usage:  python3 scripts/wrap-tenant.py <service-file> [--apply]

Without --apply it prints what it would change.
"""
import re
import sys

OPS = (
    'findFirst', 'findFirstOrThrow', 'findUnique', 'findUniqueOrThrow', 'findMany',
    'create', 'createMany', 'update', 'updateMany', 'upsert',
    'delete', 'deleteMany', 'count', 'aggregate', 'groupBy',
)
CALL = re.compile(r'this\.prisma\.(\w+)\.(' + '|'.join(OPS) + r')\s*\(')


def find_matching(text, open_idx):
    """Index of the ')' closing the '(' at open_idx, or -1."""
    depth = 0
    for i in range(open_idx, len(text)):
        ch = text[i]
        if ch in '([{':
            depth += 1
        elif ch in ')]}':
            depth -= 1
            if depth == 0:
                return i
    return -1


def tenant_ranges(text):
    """Character ranges already inside withTenant(...) / $transaction(...)."""
    out = []
    for m in re.finditer(r'(?:withTenant|\$transaction)\s*\(', text):
        open_idx = text.index('(', m.start())
        close = find_matching(text, open_idx)
        if close > 0:
            out.append((m.start(), close))
    return out


def transform(src):
    ranges = tenant_ranges(src)
    edits = []
    for m in CALL.finditer(src):
        if any(a <= m.start() <= b for a, b in ranges):
            continue  # already in a tenant context
        open_idx = src.index('(', m.end() - 1)
        close = find_matching(src, open_idx)
        if close < 0:
            continue
        model, op = m.group(1), m.group(2)
        args = src[open_idx + 1:close]
        # The body now sits one level deeper, so every line after the first
        # moves right by two spaces. Without this the result is correct but
        # ragged, and a formatter with no config in this repo would rewrite the
        # whole file rather than just this call.
        args = re.sub(r'\n(?!\s*$)', '\n  ', args)
        edits.append((m.start(), close + 1, model, op, args))
    # Apply back-to-front so earlier offsets stay valid.
    for start, end, model, op, args in reversed(edits):
        wrapped = (
            f'this.prisma.withTenant(companyId, (tx) =>\n'
            f'      tx.{model}.{op}({args}))'
        )
        src = src[:start] + wrapped + src[end:]
    return src, edits


def main():
    path = sys.argv[1]
    apply = '--apply' in sys.argv
    src = open(path).read()
    new, edits = transform(src)
    print(f'{path}: {len(edits)} call(s) would be wrapped')
    for start, end, model, op, args in edits:
        print(f'  {model}.{op}({args[:60].splitlines()[0] if args else ""}...)')
    if apply and edits:
        open(path, 'w').write(new)
        print(f'  -> written ({len(edits)} wraps)')


if __name__ == '__main__':
    main()
