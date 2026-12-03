"""Exercise the compiled picker with the same terminal and pipes as curl | sh."""

import os
from pathlib import Path
import pty
import select
import signal
import sys
from tempfile import TemporaryDirectory
from time import monotonic


def check_picker(binary, home):
    script = '''
picked=$("$ROOM_BINARY" agents --pick </dev/tty) || exit 1
[ "$picked" = codex,pi ] || exit 1
if cancelled=$("$ROOM_BINARY" agents --pick </dev/tty); then exit 1; fi
[ -z "$cancelled" ] || exit 1
echo PICKER_OK
'''
    pid, terminal = pty.fork()
    if pid == 0:
        os.execve('/bin/sh', ['sh', '-c', 'printf "%s\\n" "$1" | sh', 'sh', script],
                  {'PATH': '/usr/bin:/bin', 'HOME': home, 'ROOM_BINARY': binary})

    try:
        for prompt, answer in [(b'[codex,agy] > ', b'2\n'), (b'[codex] > ', b'3\n'),
                               (b'[codex,pi] > ', b'\n'), (b'[codex,agy] > ', b'q\n'),
                               (b'PICKER_OK', None)]:
            output = b''
            deadline = monotonic() + 10
            while prompt not in output:
                remaining = deadline - monotonic()
                if remaining <= 0 or not select.select([terminal], [], [], remaining)[0]:
                    raise TimeoutError(f'Picker timed out waiting for {prompt!r}')
                chunk = os.read(terminal, 4096)
                if not chunk:
                    raise RuntimeError(f'Picker exited before {prompt!r}')
                output += chunk
            if answer is not None:
                os.write(terminal, answer)
    except BaseException:
        # The forked session owns the shell, the pipeline, and the binary.
        try:
            os.killpg(pid, signal.SIGKILL)
        except ProcessLookupError:
            pass
        os.waitpid(pid, 0)
        raise
    else:
        _, status = os.waitpid(pid, 0)
        assert os.waitstatus_to_exitcode(status) == 0, 'Picker shell failed'
    finally:
        os.close(terminal)
    assert not (Path(home) / '.config/room/skill-agents.json').exists(), 'Picker saved a selection'


with TemporaryDirectory(prefix='room-picker-') as home:
    check_picker(str(Path(sys.argv[1]).resolve(strict=True)), home)
