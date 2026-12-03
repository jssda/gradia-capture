import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';
import Meta from 'gi://Meta';
import Pango from 'gi://Pango';
import Shell from 'gi://Shell';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import {_} from '../i18n.js';

// 结果预览浮层: shell chrome, 不抓键盘/不抢焦点; 完整选择和复制交给
// 用户点 "Open Window" 后打开的 GTK 窗口.
// Esc 通过仅在浮层存在期间注册的全局快捷键处理, 避免模态抓取打断输入法.
const DEFAULT_WIDTH = 760;
const DEFAULT_HEIGHT = 340;
const MIN_WIDTH = 480;
const MIN_HEIGHT = 220;
const MAX_WIDTH = 1200;
const MAX_HEIGHT = 800;
const LINE_HEIGHT = 18;
const CHROME_HEIGHT = 150;
const KEYBINDING_NAME = 'preview-close';

let _panel = null;
let _onClose = null;
let _settings = null;
let _keybindingAdded = false;
let _fullText = '';
let _fullTranslation = '';
let _originalLabel = null;
let _translationLabel = null;
let _infoLabel = null;
let _drag = null;
let _resize = null;
let _stageReleaseId = 0;
let _panelWidth = DEFAULT_WIDTH;
let _panelHeight = DEFAULT_HEIGHT;

function _previewText(value, lineCount) {
    const text = (value ?? '').trim();
    if (!text)
        return '';

    const lines = text.split('\n');
    let preview = lines.slice(0, lineCount).join('\n');
    if (preview.length > 2000)
        preview = `${preview.slice(0, 2000)}…`;
    else if (lines.length > lineCount)
        preview += '\n…';
    return preview;
}

function _makeButton(label, onClick, primary = false) {
    const button = new St.Button({
        style_class: primary ? 'gradia-pill-button gradia-osd-button' : 'gradia-pill-button',
        child: new St.Label({text: label, y_align: Clutter.ActorAlign.CENTER}),
        reactive: true,
        y_align: Clutter.ActorAlign.CENTER,
        style: primary
            ? 'background-color: #3a7bd5; border-radius: 9999px; padding: 6px 18px; color: #ffffff;'
            : 'background-color: rgba(255, 255, 255, 0.08); border-radius: 9999px; padding: 6px 18px;',
    });
    button.connect('clicked', onClick);
    return button;
}

function _workArea() {
    const monitor = Main.layoutManager.primaryMonitor;
    return Main.layoutManager.getWorkAreaForMonitor(monitor.index);
}

function _clampPosition(x, y, width, height) {
    const work = _workArea();
    return {
        x: Math.round(Math.min(Math.max(x, work.x), work.x + work.width - width)),
        y: Math.round(Math.min(Math.max(y, work.y), work.y + work.height - height)),
    };
}

function _visibleLines() {
    const available = _panelHeight - CHROME_HEIGHT;
    return Math.max(3, Math.floor(available / LINE_HEIGHT));
}

function _updateContent() {
    if (!_panel || !_originalLabel)
        return;

    const lines = _visibleLines();
    _originalLabel.text = _previewText(_fullText, lines) || _('No text');
    if (_translationLabel)
        _translationLabel.text = _previewText(_fullTranslation, lines) || _('No text');

    const contentWidth = _panelWidth - 28;
    if (_translationLabel) {
        const columnWidth = Math.floor((contentWidth - 16) / 2);
        _originalLabel.set_width(columnWidth);
        _translationLabel.set_width(columnWidth);
    } else {
        _originalLabel.set_width(contentWidth);
    }
    if (_infoLabel)
        _infoLabel.set_width(contentWidth);
}

function _loadGeometry() {
    if (!_settings)
        return null;
    try {
        const [x, y] = _settings.get_value('preview-position').deep_unpack();
        const [width, height] = _settings.get_value('preview-size').deep_unpack();
        return {x, y, width, height};
    } catch (e) {
        return null;
    }
}

function _saveGeometry() {
    if (!_settings || !_panel)
        return;
    try {
        _settings.set_value('preview-position',
            new GLib.Variant('(ii)', [Math.round(_panel.x), Math.round(_panel.y)]));
        _settings.set_value('preview-size',
            new GLib.Variant('(ii)', [_panelWidth, _panelHeight]));
    } catch (e) {
        // 设置写入失败不影响本次使用
    }
}

function _applySize(width, height) {
    const work = _workArea();
    const maxWidth = Math.min(MAX_WIDTH, work.width - 40);
    const maxHeight = Math.min(MAX_HEIGHT, work.height - 40);
    _panelWidth = Math.max(MIN_WIDTH, Math.min(maxWidth, Math.round(width)));
    _panelHeight = Math.max(MIN_HEIGHT, Math.min(maxHeight, Math.round(height)));
    if (!_panel)
        return;
    _panel.set_size(_panelWidth, _panelHeight);
    _updateContent();
}

function _beginStageReleaseWatch() {
    if (_stageReleaseId)
        return;
    _stageReleaseId = global.stage.connect('captured-event', (_actor, event) => {
        if (event.type() !== Clutter.EventType.BUTTON_RELEASE)
            return Clutter.EVENT_PROPAGATE;
        if (_drag)
            _endDrag();
        else if (_resize)
            _endResize();
        return Clutter.EVENT_PROPAGATE;
    });
}

function _endStageReleaseWatch() {
    if (!_stageReleaseId)
        return;
    global.stage.disconnect(_stageReleaseId);
    _stageReleaseId = 0;
}

function _grabDismissed(grab) {
    if (!grab)
        return false;
    try {
        if (typeof grab.isDismissed === 'function')
            return grab.isDismissed();
        if (typeof grab.is_dismissed === 'function')
            return grab.is_dismissed();
    } catch (e) {
        return false;
    }
    return false;
}

function _startDrag(event) {
    if (!_panel || _drag || event.get_button() !== 1)
        return Clutter.EVENT_PROPAGATE;
    const [x, y] = event.get_coords();
    _drag = {pointerX: x, pointerY: y, panelX: _panel.x, panelY: _panel.y};
    try {
        _drag.grab = global.stage.grab(_panel);
        _beginStageReleaseWatch();
    } catch (e) {
        _drag = null;
        return Clutter.EVENT_PROPAGATE;
    }
    return Clutter.EVENT_STOP;
}

function _moveDrag(event) {
    if (!_drag)
        return Clutter.EVENT_PROPAGATE;
    if (_grabDismissed(_drag.grab)) {
        _endDrag();
        return Clutter.EVENT_PROPAGATE;
    }
    const [x, y] = event.get_coords();
    const pos = _clampPosition(
        _drag.panelX + (x - _drag.pointerX),
        _drag.panelY + (y - _drag.pointerY),
        _panel.width, _panel.height);
    _panel.set_position(pos.x, pos.y);
    return Clutter.EVENT_STOP;
}

function _endDrag() {
    if (!_drag) {
        _endStageReleaseWatch();
        return Clutter.EVENT_PROPAGATE;
    }
    if (_drag.grab) {
        _drag.grab.dismiss();
        _drag.grab = null;
    }
    _drag = null;
    _endStageReleaseWatch();
    _saveGeometry();
    return Clutter.EVENT_STOP;
}

function _startResize(event) {
    if (!_panel || _resize || event.get_button() !== 1)
        return Clutter.EVENT_PROPAGATE;
    const [x, y] = event.get_coords();
    _resize = {pointerX: x, pointerY: y, width: _panelWidth, height: _panelHeight};
    try {
        _resize.grab = global.stage.grab(_panel);
        _beginStageReleaseWatch();
    } catch (e) {
        _resize = null;
        return Clutter.EVENT_PROPAGATE;
    }
    return Clutter.EVENT_STOP;
}

function _moveResize(event) {
    if (!_resize)
        return Clutter.EVENT_PROPAGATE;
    if (_grabDismissed(_resize.grab)) {
        _endResize();
        return Clutter.EVENT_PROPAGATE;
    }
    const [x, y] = event.get_coords();
    _applySize(
        _resize.width + (x - _resize.pointerX),
        _resize.height + (y - _resize.pointerY));
    return Clutter.EVENT_STOP;
}

function _endResize() {
    if (!_resize) {
        _endStageReleaseWatch();
        return Clutter.EVENT_PROPAGATE;
    }
    if (_resize.grab) {
        _resize.grab.dismiss();
        _resize.grab = null;
    }
    _resize = null;
    _endStageReleaseWatch();
    _saveGeometry();
    return Clutter.EVENT_STOP;
}

export function showResultPreview({text = '', translation = null, info = '', settings = null,
    onOpen = null, onClose = null} = {}) {
    destroyResultPreview(true);

    _fullText = text ?? '';
    _fullTranslation = translation ?? '';
    _settings = settings;

    const panel = new St.BoxLayout({
        vertical: true,
        reactive: true,
        clip_to_allocation: true,
        style: `
            spacing: 10px;
            padding: 16px;
            background-color: #1e1e23;
            border: 1px solid rgba(255, 255, 255, 0.09);
            border-radius: 16px;
            box-shadow: 0 8px 28px rgba(0, 0, 0, 0.55);
        `,
    });
    const saved = _loadGeometry();
    const initialWidth = saved?.width > 0 ? saved.width : DEFAULT_WIDTH;
    const initialHeight = saved?.height > 0 ? saved.height : DEFAULT_HEIGHT;
    panel.set_size(initialWidth, initialHeight);

    const header = new St.BoxLayout({vertical: false, reactive: true, style: 'spacing: 8px;'});
    const title = new St.Label({
        text: _('OCR + Translation'),
        x_expand: true,
        style: 'font-size: 16px; font-weight: bold; color: #ffffff; padding: 2px 0;',
    });
    const dragArea = new St.BoxLayout({
        x_expand: true,
        reactive: true,
        style: 'background-color: transparent;',
    });
    dragArea.add_child(title);
    dragArea.connect('button-press-event', (_actor, event) => _startDrag(event));
    header.add_child(dragArea);
    const closeButton = _makeButton(_('Close'), () => destroyResultPreview(true));
    header.add_child(closeButton);
    header.connect('button-press-event', (_actor, event) => {
        const source = event.get_source();
        if (source === closeButton || closeButton.contains(source))
            return Clutter.EVENT_PROPAGATE;
        return _startDrag(event);
    });
    panel.add_child(header);

    if (info) {
        const infoLabel = new St.Label({text: info, style: 'font-size: 12px; color: #b8b8bc;'});
        infoLabel.clutter_text.line_wrap = true;
        infoLabel.clutter_text.line_wrap_mode = Pango.WrapMode.WORD_CHAR;
        infoLabel.set_width(DEFAULT_WIDTH - 32);
        panel.add_child(infoLabel);
        _infoLabel = infoLabel;
    } else {
        _infoLabel = null;
    }

    const content = new St.BoxLayout({
        vertical: false,
        x_expand: true,
        y_expand: true,
        style: 'spacing: 16px;',
    });
    _originalLabel = new St.Label({
        text: '',
        x_expand: true,
        y_expand: true,
        style: 'font-size: 13px; color: #f2f2f4;',
    });
    _originalLabel.clutter_text.line_wrap = true;
    _originalLabel.clutter_text.line_wrap_mode = Pango.WrapMode.WORD_CHAR;
    const originalColumn = new St.BoxLayout({
        vertical: true,
        x_expand: true,
        y_expand: true,
        style: 'spacing: 6px;',
    });
    originalColumn.add_child(new St.Label({
        text: _('Original Text'),
        style: 'font-size: 12px; color: #9a9aa2;',
    }));
    originalColumn.add_child(_originalLabel);
    content.add_child(originalColumn);

    if (translation) {
        content.add_child(new St.Widget({
            style: 'width: 1px; background-color: rgba(255, 255, 255, 0.08);',
            y_expand: true,
        }));
        _translationLabel = new St.Label({
            text: '',
            x_expand: true,
            y_expand: true,
            style: 'font-size: 13px; color: #f2f2f4;',
        });
        _translationLabel.clutter_text.line_wrap = true;
        _translationLabel.clutter_text.line_wrap_mode = Pango.WrapMode.WORD_CHAR;
        const translationColumn = new St.BoxLayout({
            vertical: true,
            x_expand: true,
            y_expand: true,
            style: 'spacing: 6px;',
        });
        translationColumn.add_child(new St.Label({
            text: _('Translation'),
            style: 'font-size: 12px; color: #9a9aa2;',
        }));
        translationColumn.add_child(_translationLabel);
        content.add_child(translationColumn);
    } else {
        _translationLabel = null;
    }
    panel.add_child(content);

    panel.add_child(new St.Widget({
        style: 'height: 1px; background-color: rgba(255, 255, 255, 0.07);',
    }));

    const footer = new St.BoxLayout({vertical: false, style: 'spacing: 8px;'});
    footer.add_child(new St.Widget({x_expand: true}));
    footer.add_child(_makeButton(_('Open Window'), () => {
        const open = onOpen;
        destroyResultPreview(false);
        if (open)
            open();
    }, true));
    const resizeHandle = new St.Label({
        text: '◢',
        reactive: true,
        style: 'font-size: 14px; color: rgba(255, 255, 255, 0.5); padding: 0 4px;',
        y_align: Clutter.ActorAlign.CENTER,
    });
    resizeHandle.connect('button-press-event', (_actor, event) => _startResize(event));
    footer.add_child(resizeHandle);
    panel.add_child(footer);

    panel.connect('motion-event', (_actor, event) => {
        if (_resize)
            return _moveResize(event);
        if (_drag)
            return _moveDrag(event);
        return Clutter.EVENT_PROPAGATE;
    });
    panel.connect('button-release-event', () => {
        if (_resize)
            return _endResize();
        if (_drag)
            return _endDrag();
        return Clutter.EVENT_PROPAGATE;
    });

    const work = _workArea();
    Main.layoutManager.addChrome(panel);

    _panel = panel;
    _onClose = onClose;
    _applySize(initialWidth, initialHeight);

    let posX = Math.round(work.x + (work.width - _panelWidth) / 2);
    let posY = work.y + 80;
    if (saved && saved.x >= 0 && saved.y >= 0) {
        const pos = _clampPosition(saved.x, saved.y, _panelWidth, _panelHeight);
        posX = pos.x;
        posY = pos.y;
    }
    panel.set_position(posX, posY);

    if (_settings) {
        try {
            Main.wm.addKeybinding(KEYBINDING_NAME, _settings, Meta.KeyBindingFlags.NONE,
                Shell.ActionMode.NORMAL | Shell.ActionMode.OVERVIEW,
                () => {
                    destroyResultPreview(true);
                    return true;
                });
            _keybindingAdded = true;
        } catch (e) {
            _keybindingAdded = false;
            console.warn(`[gradia-capture] cannot bind preview close shortcut: ${e.message}`);
        }
    }
}

export function destroyResultPreview(callOnClose = true) {
    if (_keybindingAdded) {
        try {
            Main.wm.removeKeybinding(KEYBINDING_NAME);
        } catch (e) {
            // 快捷键可能已经被移除
        }
        _keybindingAdded = false;
    }
    _endStageReleaseWatch();
    if (_drag?.grab) {
        _drag.grab.dismiss();
        _drag = null;
    }
    if (_resize?.grab) {
        _resize.grab.dismiss();
        _resize = null;
    }

    const panel = _panel;
    _panel = null;
    if (panel)
        panel.destroy();

    const callback = _onClose;
    _onClose = null;
    _settings = null;
    _fullText = '';
    _fullTranslation = '';
    _originalLabel = null;
    _translationLabel = null;
    _infoLabel = null;
    if (panel && callOnClose && callback)
        callback();
}
