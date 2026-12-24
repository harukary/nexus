#!/usr/bin/env python3
"""Reject colliding output destinations before any worker opens them."""

import os
import sys


def main():
    paths = {}
    inodes = {}
    for path in sys.argv[1:]:
        # Empty optional outputs do not represent a destination. Relative paths
        # use the wrapper's cwd, as do shell redirects and codex exec -o.
        if not path:
            continue
        resolved = os.path.realpath(path)
        try:
            stat = os.stat(resolved)
        except FileNotFoundError:
            inode = None
        else:
            inode = (stat.st_dev, stat.st_ino)
        previous = paths.get(resolved)
        if previous is None and inode is not None:
            previous = inodes.get(inode)
        if previous is not None:
            print(f"output path collision: {previous!r} and {path!r}", file=sys.stderr)
            return 2
        paths[resolved] = path
        if inode is not None:
            inodes[inode] = path
    return 0


if __name__ == "__main__":
    sys.exit(main())
