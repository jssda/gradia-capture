import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

// 独立结果窗口的生命周期与双向通信:
// - 初始结果写临时 JSON 文件, 由窗口进程读取;
// - 运行期间通过 stdin/stdout 的 JSON 行交换 "重新识别/选择器变化" 与 "更新/忙碌/错误".
let _process = null;
let _payloadPath = null;
let _onClose = null;
let _onRerun = null;
let _onSelection = null;
let _stdin = null;
let _windowCreatedId = 0;

function _unlink(path) {
    if (!path)
        return;
    try {
        GLib.unlink(path);
    } catch (e) {
        // 文件可能已经被清理
    }
}

function _reset() {
    if (_windowCreatedId) {
        global.display.disconnect(_windowCreatedId);
        _windowCreatedId = 0;
    }
    _stdin = null;
    _onClose = null;
    _onRerun = null;
    _onSelection = null;
}

export function showResultWindow({extensionPath, payload, onClose = null, onRerun = null,
    onSelection = null} = {}) {
    closeResultWindow();

    const scriptPath = GLib.build_filenamev([extensionPath, 'ocr', 'gtkResultWindow.js']);
    const gjs = GLib.find_program_in_path('gjs');
    if (!gjs) {
        console.warn('[gradia-capture] gjs was not found; cannot show the result window');
        return false;
    }

    const path = GLib.build_filenamev([
        GLib.get_tmp_dir(),
        `gradia-result-${GLib.uuid_string_random()}.json`,
    ]);
    try {
        GLib.file_set_contents_full(path, JSON.stringify(payload),
            GLib.FileSetContentsFlags.CONSISTENT | GLib.FileSetContentsFlags.DURABLE, 0o600);
    } catch (e) {
        console.warn(`[gradia-capture] cannot write the result payload: ${e.message}`);
        return false;
    }

    let process;
    try {
        const launcher = new Gio.SubprocessLauncher({
            flags: Gio.SubprocessFlags.STDIN_PIPE | Gio.SubprocessFlags.STDOUT_PIPE |
                Gio.SubprocessFlags.STDERR_SILENCE,
        });
        process = launcher.spawnv([gjs, scriptPath, path]);
    } catch (e) {
        console.warn(`[gradia-capture] cannot start the result window: ${e.message}`);
        _unlink(path);
        _reset();
        return false;
    }

    _process = process;
    _payloadPath = path;
    _onClose = onClose;
    _onRerun = onRerun;
    _onSelection = onSelection;

    try {
        _stdin = new Gio.DataOutputStream({base_stream: process.get_stdin_pipe()});
    } catch (e) {
        _stdin = null;
    }

    const reader = new Gio.DataInputStream({base_stream: process.get_stdout_pipe()});
    _readRequests(reader);
    _trackAbove(process);

    process.wait_check_async(null, (proc, result) => {
        try {
            proc.wait_check_finish(result);
        } catch (e) {
            // 非零退出码说明窗口进程异常, 仍然需要收尾
        }
        if (_process !== proc)
            return;
        _process = null;
        _unlink(_payloadPath);
        _payloadPath = null;
        const callback = _onClose;
        _reset();
        if (callback)
            callback();
    });
    return true;
}

export function closeResultWindow() {
    const process = _process;
    _process = null;
    if (process) {
        try {
            process.force_exit();
        } catch (e) {
            // 进程可能已经退出
        }
    }
    _unlink(_payloadPath);
    _payloadPath = null;
    const callback = _onClose;
    _reset();
    if (callback)
        callback();
}

function _readRequests(reader) {
    reader.read_line_async(GLib.PRIORITY_DEFAULT, null, (stream, result) => {
        let line = null;
        try {
            [line] = stream.read_line_finish_utf8(result);
        } catch (e) {
            return;
        }
        if (line === null)
            return;

        try {
            _handleMessage(JSON.parse(line));
        } catch (e) {
            console.warn(`[gradia-capture] invalid result window message: ${e.message}`);
        }
        _readRequests(stream);
    });
}

function _handleMessage(message) {
    if (message.type === 'selection') {
        if (_onSelection)
            _onSelection(message);
        return;
    }
    if (message.type !== 'rerun' || !_onRerun)
        return;

    _send({type: 'busy'});
    Promise.resolve(_onRerun(message))
        .then(result => {
            if (!result)
                return;
            _send({
                type: 'update',
                text: result.text ?? '',
                translation: result.translation ?? null,
                info: result.info ?? '',
                notice: result.notice ?? null,
            });
        })
        .catch(e => {
            _send({type: 'error', message: e.message ?? String(e)});
        });
}

function _send(message) {
    if (!_stdin)
        return;
    try {
        _stdin.put_string(JSON.stringify(message) + '\n', null);
        _stdin.flush(null);
    } catch (e) {
        // 窗口已经关闭
    }
}

function _trackAbove(process) {
    let pid = 0;
    try {
        pid = Number(process.get_identifier());
    } catch (e) {
        pid = 0;
    }

    const apply = metaWindow => {
        if (!metaWindow)
            return false;
        let match = false;
        if (pid) {
            try {
                match = Number(metaWindow.get_pid()) === pid;
            } catch (e) {
                match = false;
            }
        }
        if (!match && metaWindow.get_title() === 'OCR + Translation')
            match = true;
        if (!match)
            return false;
        try {
            metaWindow.make_above();
        } catch (e) {
            // 置顶失败时仍然保留窗口
        }
        try {
            metaWindow.raise();
        } catch (e) {
            // 忽略
        }
        return true;
    };

    for (const actor of global.get_window_actors()) {
        if (apply(actor.meta_window))
            return;
    }

    _windowCreatedId = global.display.connect('window-created', (_display, metaWindow) => {
        if (!apply(metaWindow))
            return;
        if (_windowCreatedId) {
            global.display.disconnect(_windowCreatedId);
            _windowCreatedId = 0;
        }
    });
}
