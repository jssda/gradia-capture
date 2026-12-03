// 独立 GTK4 结果窗口 (Wayland): 文本选择/滚动/复制交给系统控件.
// 初始结果从 JSON 文件读入, 之后与扩展通过 stdin/stdout 的 JSON 行通信.
imports.gi.versions.Gtk = '4.0';

const GLib = imports.gi.GLib;
const Gio = imports.gi.Gio;
const Gtk = imports.gi.Gtk;
const Gdk = imports.gi.Gdk;

let GioUnix = null;
try {
    GioUnix = imports.gi.GioUnix;
} catch (e) {
    GioUnix = null;
}
const UnixInputStream = GioUnix?.InputStream ?? Gio.UnixInputStream;
const UnixOutputStream = GioUnix?.OutputStream ?? Gio.UnixOutputStream;

Gtk.init();

function fail(message) {
    printerr(`[gradia-result] ${message}`);
    imports.system.exit(1);
}

const payloadPath = ARGV[0];
if (!payloadPath)
    fail('missing result payload path');

let payload;
try {
    const [ok, contents] = GLib.file_get_contents(payloadPath);
    if (!ok)
        throw new Error('cannot read payload');
    payload = JSON.parse(new TextDecoder('utf-8').decode(contents));
} catch (e) {
    fail(`cannot load payload: ${e.message}`);
}

const labels = payload.labels ?? {};
const selectors = payload.selectors ?? {};
const initial = selectors.current ?? {};

try {
    Gtk.Settings.get_default().gtk_application_prefer_dark_theme = true;
} catch (e) {
    // 主题设置失败不影响功能
}

const loop = new GLib.MainLoop(null, false);
const window = new Gtk.Window({
    title: payload.title ?? 'OCR + Translation',
    default_width: 1000,
    default_height: 640,
});

const root = new Gtk.Box({
    orientation: Gtk.Orientation.VERTICAL,
    spacing: 10,
    margin_top: 12,
    margin_bottom: 12,
    margin_start: 12,
    margin_end: 12,
});
window.set_child(root);

const infoLabel = new Gtk.Label({
    label: payload.info ?? '',
    xalign: 0,
    wrap: true,
    selectable: true,
});
root.append(infoLabel);

const selectorRow = new Gtk.Box({orientation: Gtk.Orientation.HORIZONTAL, spacing: 8});
root.append(selectorRow);

const engineItems = selectors.ocrEngines ?? [];
const translateItems = selectors.translateProviders ?? [];
const languageItems = selectors.languages ?? [];

const state = {
    ocrProvider: initial.ocrProvider ?? engineItems[0]?.id ?? '',
    translateProvider: initial.translateProvider ?? translateItems[0]?.id ?? '',
    targetLang: initial.targetLang ?? languageItems[0]?.id ?? '',
};

function makeDropdown(items, currentId) {
    const list = Gtk.StringList.new(items.map(item => item.label));
    const dropdown = Gtk.DropDown.new(list, null);
    const index = items.findIndex(item => item.id === currentId);
    if (index >= 0)
        dropdown.set_selected(index);
    return dropdown;
}

const engineDropdown = makeDropdown(engineItems, state.ocrProvider);
const translateDropdown = makeDropdown(translateItems, state.translateProvider);
const languageDropdown = makeDropdown(languageItems, state.targetLang);

function addSelector(title, dropdown) {
    selectorRow.append(new Gtk.Label({label: title}));
    selectorRow.append(dropdown);
}

addSelector(labels.engine ?? 'OCR engine', engineDropdown);
addSelector(labels.translationLabel ?? 'Translation', translateDropdown);
addSelector(labels.targetLanguage ?? 'Target language', languageDropdown);
selectorRow.append(new Gtk.Box({hexpand: true}));

const rerunButton = new Gtk.Button({label: labels.recognizeAgain ?? 'Recognize again'});
selectorRow.append(rerunButton);

const content = new Gtk.Box({
    orientation: Gtk.Orientation.HORIZONTAL,
    spacing: 12,
    vexpand: true,
});
root.append(content);

function makeColumn(title, body, copyLabel) {
    const column = new Gtk.Box({
        orientation: Gtk.Orientation.VERTICAL,
        spacing: 6,
        hexpand: true,
    });
    column.append(new Gtk.Label({label: title, xalign: 0}));

    const view = new Gtk.TextView({
        editable: false,
        cursor_visible: false,
        wrap_mode: Gtk.WrapMode.WORD_CHAR,
        vexpand: true,
        hexpand: true,
    });
    const buffer = view.get_buffer();
    buffer.set_text(body ?? '', -1);

    const scrolled = new Gtk.ScrolledWindow({vexpand: true, hexpand: true});
    scrolled.set_child(view);
    column.append(scrolled);

    const copyButton = new Gtk.Button({label: copyLabel});
    copyButton.connect('clicked', () => {
        Gdk.Display.get_default().get_clipboard()
            .set_content(Gdk.ContentProvider.new_for_value(buffer.get_text(
                buffer.get_start_iter(), buffer.get_end_iter(), false)));
    });
    column.append(copyButton);
    return {column, buffer};
}

const originalColumn = makeColumn(
    labels.original ?? 'Original Text',
    payload.text ?? '',
    labels.copyOriginal ?? 'Copy Original');
content.append(originalColumn.column);

const translationColumn = makeColumn(
    labels.translation ?? 'Translation',
    payload.translation ?? '',
    labels.copyTranslation ?? 'Copy Translation');
translationColumn.column.visible = !!payload.translation;
content.append(translationColumn.column);

const noticeLabel = new Gtk.Label({
    label: payload.notice ?? '',
    xalign: 0,
    wrap: true,
    selectable: true,
});
noticeLabel.visible = !!payload.notice;
root.append(noticeLabel);

const stdout = new Gio.DataOutputStream({
    base_stream: new UnixOutputStream({fd: 1, close_fd: false}),
});

function send(message) {
    try {
        stdout.put_string(JSON.stringify(message) + '\n', null);
        stdout.flush(null);
    } catch (e) {
        // 扩展已经关闭窗口时忽略
    }
}

function sendSelection() {
    send({type: 'selection', ...state});
}

function setBusy(busy) {
    engineDropdown.set_sensitive(!busy);
    translateDropdown.set_sensitive(!busy);
    languageDropdown.set_sensitive(!busy);
    rerunButton.set_sensitive(!busy);
    if (busy) {
        noticeLabel.set_label(labels.busy ?? 'Recognizing…');
        noticeLabel.visible = true;
    }
}

engineDropdown.connect('notify::selected', () => {
    const index = engineDropdown.get_selected();
    if (index < engineItems.length) {
        state.ocrProvider = engineItems[index].id;
        sendSelection();
    }
});
translateDropdown.connect('notify::selected', () => {
    const index = translateDropdown.get_selected();
    if (index < translateItems.length) {
        state.translateProvider = translateItems[index].id;
        sendSelection();
    }
});
languageDropdown.connect('notify::selected', () => {
    const index = languageDropdown.get_selected();
    if (index < languageItems.length) {
        state.targetLang = languageItems[index].id;
        sendSelection();
    }
});

rerunButton.connect('clicked', () => {
    setBusy(true);
    send({type: 'rerun', ...state});
});

const stdin = new Gio.DataInputStream({
    base_stream: new UnixInputStream({fd: 0, close_fd: false}),
});

function handleMessage(message) {
    if (message.type === 'busy') {
        setBusy(true);
        return;
    }
    if (message.type === 'error') {
        setBusy(false);
        noticeLabel.set_label(message.message ?? '');
        noticeLabel.visible = true;
        return;
    }
    if (message.type !== 'update')
        return;

    originalColumn.buffer.set_text(message.text ?? '', -1);
    translationColumn.buffer.set_text(message.translation ?? '', -1);
    translationColumn.column.visible = !!message.translation;
    infoLabel.set_label(message.info ?? '');
    noticeLabel.set_label(message.notice ?? '');
    noticeLabel.visible = !!message.notice;
    setBusy(false);
}

function readUpdates() {
    stdin.read_line_async(GLib.PRIORITY_DEFAULT, null, (stream, result) => {
        let line = null;
        try {
            [line] = stream.read_line_finish_utf8(result);
        } catch (e) {
            return;
        }
        if (line === null)
            return;
        try {
            handleMessage(JSON.parse(line));
        } catch (e) {
            // 忽略无法解析的行
        }
        readUpdates();
    });
}

readUpdates();

const keyController = new Gtk.EventControllerKey();
keyController.connect('key-pressed', (_controller, keyval) => {
    if (keyval === Gdk.KEY_Escape) {
        window.close();
        return true;
    }
    return false;
});
window.add_controller(keyController);

window.connect('close-request', () => {
    loop.quit();
    return false;
});

// 接受焦点切换; 置顶由扩展的窗口管理器调用负责
window.present();
loop.run();
