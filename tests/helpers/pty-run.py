#!/usr/bin/env python3
"""Run a command at a real terminal (a pty) and type at it.

usage: pty-run.py <typed-ahead> <answers-json> <cmd> [args...]

`typed-ahead` is written as soon as the command starts, before it has asked
anything. Each string in `answers-json` is typed 0.4s after the next
`[y/N]` appears. Prints what the command wrote, then exits with its status.
"""
import json, os, pty, select, sys, time

ahead = sys.argv[1].encode()
answers = [a.encode() for a in json.loads(sys.argv[2])]
argv = sys.argv[3:]

pid, fd = pty.fork()
if pid == 0:
    os.execvp(argv[0], argv)

out = b''
asked = 0
due = None
sent_ahead = False
started = time.time()
status = None
while time.time() - started < 20:
    if not sent_ahead and time.time() - started > 0.15:
        os.write(fd, ahead)
        sent_ahead = True
    if due is not None and time.time() >= due:
        os.write(fd, answers.pop(0) if answers else b'\r')
        due = None
    ready, _, _ = select.select([fd], [], [], 0.05)
    if ready:
        try:
            chunk = os.read(fd, 4096)
        except OSError:
            break
        if not chunk:
            break
        out += chunk
        seen = out.count(b'[y/N]')
        if seen > asked and due is None:
            asked += 1
            due = time.time() + 0.4
    done, code = os.waitpid(pid, os.WNOHANG)
    if done:
        status = code
        # Whatever is left to read.
        try:
            while select.select([fd], [], [], 0.1)[0]:
                chunk = os.read(fd, 4096)
                if not chunk:
                    break
                out += chunk
        except OSError:
            pass
        break
if status is None:
    # The terminal closed first (a read error is how a pty says so): the command is on its way out.
    deadline = time.time() + 5
    while status is None and time.time() < deadline:
        done, code = os.waitpid(pid, os.WNOHANG)
        if done:
            status = code
        else:
            time.sleep(0.05)
    if status is None:
        os.kill(pid, 9)
sys.stdout.write(out.decode('utf8', 'replace'))
sys.exit(0 if status is not None and os.WIFEXITED(status) and os.WEXITSTATUS(status) == 0 else 1)
