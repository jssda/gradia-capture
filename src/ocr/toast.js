import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';
import Pango from 'gi://Pango';
import Shell from 'gi://Shell';
import St from 'gi://St';

import * as Animation from 'resource:///org/gnome/shell/ui/animation.js';
import * as BoxPointer from 'resource:///org/gnome/shell/ui/boxpointer.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';

import {languageLabel, TARGET_LANGUAGES} from './languages.js';
import {_} from '../i18n.js';

const PANEL_PADDING = 16;
const PANEL_GAP = 16;
const PANEL_WIDTH_MAX = 940;
const PANEL_WIDTH_MIN = 620;
const PANEL_MARGIN = 24;
// 默认顶部位置, 相对工作区高度; 面板可拖动并把位置记到 gsettings, 这里只决定首次出现的位置
const PANEL_TOP_RATIO = 0.16;
const COLUMN_HEIGHT_MAX = 360;
const ANIMATION_TIME = 160;
const DRAG_BUTTON = 1;

const ENGINE_LABELS = {
    gradia: () => _('Gradia app'),
    rapidocr: () => _('RapidOCR (local engine)'),
    llm: () => _('LLM'),
};

const TRANSLATE_LABELS = {
    none: () => _('No translation'),
    google: () => _('Google Translate'),
    llm: () => _('LLM'),
};

let _activePanel = null;
let _busyToast = null;

function _sectionTitle(text) {
    return new St.Label({
        text,
        y_align: Clutter.ActorAlign.CENTER,
        style: 'font-size: 11px; font-weight: bold; opacity: 0.6;',
    });
}

// 选项按钮 + 下拉菜单 (shell 的 PopupMenu)
class Selector {
    constructor(panel, label, items, onSelect, side = St.Side.BOTTOM) {
        this._panel = panel;
        this._onSelect = onSelect;
        this._destroyed = false;

        this.button = new St.Button({
            style_class: 'gradia-pill-button gradia-osd-button',
            child: new St.Label({text: label, y_align: Clutter.ActorAlign.CENTER}),
            reactive: true,
            y_align: Clutter.ActorAlign.CENTER,
        });

        this._menu = new PopupMenu.PopupMenu(this.button, 0.0, side);
        this._menu.actor.hide();
        Main.uiGroup.add_child(this._menu.actor);
        this._manager = new PopupMenu.PopupMenuManager(this.button);
        this._manager.addMenu(this._menu);
        panel._selectors.push(this);

        for (const item of items) {
            this._menu.addAction(item.label, () => {
                if (!this._destroyed && !this._panel._destroyed)
                    this._onSelect(item.id);
            });
        }

        this._clickedId = this.button.connect('clicked', () => {
            if (!this._destroyed && !this._panel._busy)
                this._menu.open(BoxPointer.PopupAnimation.FULL);
        });
    }

    setLabel(text) {
        if (this._destroyed)
            return;
        this.button.get_child().text = text;
    }

    destroy() {
        if (this._destroyed)
            return;
        this._destroyed = true;
        if (this._clickedId) {
            this.button.disconnect(this._clickedId);
            this._clickedId = 0;
        }
        try {
            this._manager.removeMenu(this._menu);
        } catch (e) {
            // 管理器可能已随面板一起销毁, 忽略
        }
        this._menu.destroy();
    }
}

class OcrResultPanel {
    constructor({text = '', translation = null, ms = 0, notice = null, engine = 'llm',
        translateProvider = 'none', targetLang = 'zh-CN', onRerun = null, settings = null,
        onClose = null} = {}) {
        this._engine = engine;
        this._translateProvider = translateProvider;
        this._targetLang = targetLang;
        this._onRerun = onRerun;
        this._settings = settings;
        this._text = text;
        this._translation = translation;
        this._ms = ms;
        this._notice = notice;
        this._busy = false;
        this._destroyed = false;
        this._selectors = [];
        this._signalIds = [];
        this._onClose = onClose;
        this._grab = null;
        this._stageCaptureId = 0;
        this._selectableTexts = [];
        this._drag = null;
        this._savedPosition = this._readSavedPosition();

        const monitor = Main.layoutManager.primaryMonitor;
        const monitorWidth = monitor?.width ?? 1280;
        const monitorHeight = monitor?.height ?? 800;
        this._width = Math.min(PANEL_WIDTH_MAX, Math.max(PANEL_WIDTH_MIN, monitorWidth - PANEL_MARGIN * 2));
        this._columnHeight = Math.min(COLUMN_HEIGHT_MAX, Math.max(160, monitorHeight * 0.40));

        this._container = new St.BoxLayout({
            vertical: true,
            reactive: true,
            style: `
                spacing: 10px;
                padding: ${PANEL_PADDING}px;
                background-color: #222226;
                border: 1px solid #3a3a3d;
                border-radius: 14px;
                box-shadow: 0 6px 24px rgba(0, 0, 0, 0.5);
            `,
        });
        this._container.set_width(this._width);

        this._buildHeader();
        this._buildSelectors();
        this._contentBox = new St.BoxLayout({vertical: false, style: `spacing: ${PANEL_GAP}px;`});
        this._container.add_child(this._contentBox);
        this._buildNotice();
        this._buildButtons();
        this._render();

        this._addToStage();
    }

    _buildHeader() {
        const header = new St.BoxLayout({vertical: false, style: 'spacing: 10px;', reactive: true});

        this._titleLabel = new St.Label({
            text: _('OCR'),
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
            style: 'font-size: 15px; font-weight: bold;',
        });
        header.add_child(this._titleLabel);

        this._msLabel = new St.Label({
            y_align: Clutter.ActorAlign.CENTER,
            style: 'font-size: 12px; opacity: 0.7;',
        });
        header.add_child(this._msLabel);

        const closeButton = new St.Button({
            style_class: 'gradia-circle-button gradia-selection-trash',
            child: new St.Icon({icon_name: 'window-close-symbolic', style: 'icon-size: 14px;'}),
            reactive: true,
            y_align: Clutter.ActorAlign.CENTER,
        });
        closeButton.set_size(28, 28);
        this._signalIds.push([closeButton, closeButton.connect('clicked', () => this.destroy())]);
        header.add_child(closeButton);

        // 标题栏充当拖动把手; 正文区域留给文本选择
        this._signalIds.push([header, header.connect('button-press-event', (_actor, event) => this._onDragStart(event))]);
        this._signalIds.push([header, header.connect('motion-event', (_actor, event) => this._onDragMotion(event))]);
        this._signalIds.push([header, header.connect('button-release-event', (_actor, event) => this._onDragEnd(event))]);

        this._container.add_child(header);
    }

    _onDragStart(event) {
        if (this._destroyed || !this._container || event.get_button() !== DRAG_BUTTON)
            return Clutter.EVENT_PROPAGATE;
        const [x, y] = event.get_coords();
        this._drag = {startX: x, startY: y, panelX: this._container.x, panelY: this._container.y};
        return Clutter.EVENT_STOP;
    }

    _onDragMotion(event) {
        if (!this._drag || this._destroyed || !this._container)
            return Clutter.EVENT_PROPAGATE;
        const [x, y] = event.get_coords();
        const pos = this._clampPosition(
            this._drag.panelX + Math.round(x - this._drag.startX),
            this._drag.panelY + Math.round(y - this._drag.startY),
            this._container.get_width(), this._container.get_height());
        this._container.set_position(pos.x, pos.y);
        return Clutter.EVENT_STOP;
    }

    _onDragEnd() {
        if (!this._drag)
            return Clutter.EVENT_PROPAGATE;
        this._drag = null;
        this._saveCurrentPosition();
        return Clutter.EVENT_STOP;
    }

    _buildSelectors() {
        const row = new St.BoxLayout({vertical: false, style: 'spacing: 8px;'});

        row.add_child(_sectionTitle(_('OCR engine')));
        this._engineSelector = new Selector(this,
            ENGINE_LABELS[this._engine]?.() ?? this._engine,
            [
                {id: 'rapidocr', label: _('RapidOCR (local engine)')},
                {id: 'llm', label: _('LLM')},
            ],
            id => this._selectEngine(id));
        row.add_child(this._engineSelector.button);

        this._translateTitle = _sectionTitle(_('Translation'));
        row.add_child(this._translateTitle);
        this._translateSelector = new Selector(this,
            TRANSLATE_LABELS[this._translateProvider]?.() ?? this._translateProvider,
            [
                {id: 'none', label: _('No translation')},
                {id: 'google', label: _('Google Translate')},
                {id: 'llm', label: _('LLM')},
            ],
            id => this._selectTranslateProvider(id));
        row.add_child(this._translateSelector.button);

        this._langTitle = _sectionTitle(_('Target language'));
        row.add_child(this._langTitle);
        this._langSelector = new Selector(this,
            languageLabel(this._targetLang),
            TARGET_LANGUAGES.map(lang => ({id: lang.id, label: lang.label})),
            id => this._selectTargetLang(id));
        row.add_child(this._langSelector.button);

        const spacer = new St.Widget({x_expand: true});
        row.add_child(spacer);

        if (this._onRerun) {
            this._rerunButton = new St.Button({
                style_class: 'gradia-pill-button gradia-osd-button',
                child: new St.Label({text: _('Recognize again'), y_align: Clutter.ActorAlign.CENTER}),
                reactive: true,
                y_align: Clutter.ActorAlign.CENTER,
            });
            this._signalIds.push([this._rerunButton, this._rerunButton.connect('clicked', () => {
                if (!this._busy)
                    this._rerun();
            })]);
            row.add_child(this._rerunButton);
        }

        this._container.add_child(row);
    }

    _buildNotice() {
        this._noticeLabel = new St.Label({
            x_expand: true,
            style: 'font-size: 12px; color: #f5a623;',
        });
        this._noticeLabel.clutter_text.line_wrap = true;
        this._noticeLabel.clutter_text.line_wrap_mode = Pango.WrapMode.WORD_CHAR;
        this._container.add_child(this._noticeLabel);
    }

    _buildButtons() {
        this._buttonsBox = new St.BoxLayout({vertical: false, style: 'spacing: 8px;'});

        this._copyTextButton = this._makeButton(_('Copy Original'), () => {
            St.Clipboard.get_default().set_text(St.ClipboardType.CLIPBOARD, this._text);
            this.destroy();
        });
        this._buttonsBox.add_child(this._copyTextButton);

        this._copyTranslationButton = this._makeButton(_('Copy Translation'), () => {
            St.Clipboard.get_default().set_text(St.ClipboardType.CLIPBOARD, this._translation ?? '');
            this.destroy();
        });
        this._buttonsBox.add_child(this._copyTranslationButton);

        const closeButton = this._makeButton(_('Close'), () => this.destroy());
        this._buttonsBox.add_child(closeButton);

        this._hintLabel = new St.Label({
            text: _('Drag the title bar to move the panel; select text and press Ctrl+C to copy'),
            style: 'font-size: 11px; opacity: 0.55;',
        });
        this._hintLabel.clutter_text.line_wrap = true;
        this._hintLabel.clutter_text.line_wrap_mode = Pango.WrapMode.WORD_CHAR;
        this._container.add_child(this._hintLabel);

        this._container.add_child(this._buttonsBox);
    }

    _makeButton(label, onClick) {
        const button = new St.Button({
            style_class: 'gradia-pill-button gradia-osd-button',
            child: new St.Label({text: label, y_align: Clutter.ActorAlign.CENTER}),
            reactive: true,
            x_expand: true,
        });
        this._signalIds.push([button, button.connect('clicked', onClick)]);
        return button;
    }

    _render() {
        if (this._destroyed)
            return;
        this._titleLabel.text = this._translation ? _('OCR + Translation') : _('OCR');
        this._msLabel.text = this._ms > 0 ? `${_('Time')}: ${this._ms} ms` : '';

        this._translateTitle.visible = true;
        this._translateSelector.button.visible = true;

        const hasTranslation = !!this._translation;
        this._langTitle.visible = hasTranslation;

        this._contentBox.destroy_all_children();
        this._selectableTexts = [];

        const columnWidth = hasTranslation
            ? Math.round((this._width - PANEL_PADDING * 2 - PANEL_GAP) / 2)
            : this._width - PANEL_PADDING * 2;

        this._contentBox.add_child(this._buildColumn(_('Original Text'), this._text, columnWidth));
        if (hasTranslation)
            this._contentBox.add_child(this._buildColumn(_('Translation'), this._translation, columnWidth));

        this._copyTranslationButton.visible = hasTranslation;
        this._noticeLabel.text = this._notice ?? '';
        this._noticeLabel.visible = !!this._notice;
    }

    _buildColumn(title, body, width) {
        const box = new St.BoxLayout({vertical: true, style: 'spacing: 4px;'});
        box.add_child(_sectionTitle(title));

        const label = new St.Label({
            text: body ?? '',
            style: 'font-size: 13px;',
            x_expand: true,
        });
        label.clutter_text.line_wrap = true;
        label.clutter_text.line_wrap_mode = Pango.WrapMode.WORD_CHAR;
        // St.Label 默认 ellipsize=END; 此时 ClutterText 的最小高度只有一行,
        // 而 ScrollView 用最小高度算滚动范围, 长文本会显示不全且滚不动
        label.clutter_text.ellipsize = Pango.EllipsizeMode.NONE;
        label.set_width(Math.max(120, width - 16));
        this._makeSelectable(label.clutter_text);

        // St.ScrollView 的子节点必须实现 St.Scrollable, St.Label 不行, 外面包一层 BoxLayout
        const content = new St.BoxLayout({
            vertical: true,
            style: 'padding: 8px;',
            x_expand: true,
        });
        content.add_child(label);
        content.set_width(width);

        const scroll = new St.ScrollView({
            hscrollbar_policy: St.PolicyType.NEVER,
            vscrollbar_policy: St.PolicyType.AUTOMATIC,
            overlay_scrollbars: true,
            child: content,
            style: 'background-color: rgba(255, 255, 255, 0.04); border-radius: 8px;',
        });
        scroll.set_size(width, this._columnHeight);

        box.add_child(scroll);
        return box;
    }

    // 允许只复制选中的部分文字: 先让内部 ClutterText 自己处理鼠标拖选,
    // Ctrl+C 由面板的 stage 捕获处理 (ClutterText 不可编辑时不会自行复制)
    _makeSelectable(text) {
        text.set_selectable(true);
        text.reactive = true;

        const background = text.get_selection_color();
        background.red = 0x3a;
        background.green = 0x7b;
        background.blue = 0xd5;
        background.alpha = 0xcc;
        text.set_selection_color(background);

        const foreground = text.get_selected_text_color();
        foreground.red = 0xff;
        foreground.green = 0xff;
        foreground.blue = 0xff;
        foreground.alpha = 0xff;
        text.set_selected_text_color(foreground);

        this._selectableTexts.push(text);
        text.connect('button-press-event', () => {
            for (const other of this._selectableTexts) {
                if (other !== text)
                    other.set_selection(0, 0);
            }
            return Clutter.EVENT_PROPAGATE;
        });
    }

    _copyCurrentSelection() {
        for (const text of this._selectableTexts) {
            // get_selection 返回空字符串/NULL 表示没有选中, 由 ClutterText 处理字符偏移
            const selected = text.get_selection();
            if (!selected)
                continue;
            St.Clipboard.get_default().set_text(St.ClipboardType.CLIPBOARD, selected);
            return true;
        }
        return false;
    }

    _selectEngine(id) {
        if (this._destroyed)
            return;
        this._engine = id;
        this._engineSelector.setLabel(ENGINE_LABELS[id]?.() ?? id);
        if (this._settings)
            this._settings.set_string('ocr-provider', id);
    }

    _selectTranslateProvider(id) {
        if (this._destroyed)
            return;
        this._translateProvider = id;
        this._translateSelector.setLabel(TRANSLATE_LABELS[id]?.() ?? id);
        if (this._settings)
            this._settings.set_string('translate-provider', id);
    }

    _selectTargetLang(id) {
        if (this._destroyed)
            return;
        this._targetLang = id;
        this._langSelector.setLabel(languageLabel(id));
        if (this._settings)
            this._settings.set_string('translate-target-lang', id);
    }

    async _rerun() {
        if (!this._onRerun || this._busy || this._destroyed)
            return;

        this._busy = true;
        this._setControlsSensitive(false);
        this._notice = _('Recognizing…');
        this._noticeLabel.text = this._notice;
        this._noticeLabel.visible = true;

        try {
            const result = await this._onRerun({
                ocrProvider: this._engine,
                translateProvider: this._translateProvider,
                targetLang: this._targetLang,
            });
            if (!result || this._destroyed)
                return;
            this._text = result.text ?? '';
            this._translation = result.translation ?? null;
            this._ms = result.ms?.total ?? 0;
            this._engine = result.engine ?? this._engine;
            this._notice = result.notice ?? null;
            this._render();
        } catch (e) {
            if (this._destroyed)
                return;
            this._notice = e.message ?? String(e);
            this._noticeLabel.text = this._notice;
            this._noticeLabel.visible = true;
        } finally {
            this._busy = false;
            if (!this._destroyed)
                this._setControlsSensitive(true);
        }
    }

    _setControlsSensitive(sensitive) {
        if (this._destroyed)
            return;
        this._engineSelector.button.reactive = sensitive;
        this._translateSelector.button.reactive = sensitive;
        this._langSelector.button.reactive = sensitive;
        if (this._rerunButton)
            this._rerunButton.reactive = sensitive;
    }

    _addToStage() {
        Main.layoutManager.addChrome(this._container);

        const monitor = Main.layoutManager.primaryMonitor;
        if (!monitor)
            return;

        const [, naturalHeight] = this._container.get_preferred_height(this._width);
        const {x: targetX, y: targetY} = this._targetPosition(this._width, naturalHeight);
        const hiddenY = targetY - naturalHeight - 20;

        this._container.set_position(targetX, hiddenY);
        this._container.opacity = 0;
        this._container.show();

        this._container.ease({
            y: targetY,
            opacity: 255,
            duration: ANIMATION_TIME,
            mode: Clutter.AnimationMode.EASE_OUT_CUBIC,
        });

        // 抓取键盘后 Esc 才能可靠到达面板 (Wayland 下没有 grabs 时按键属于应用窗口);
        // 只拦截 Esc / Ctrl+C, 其它按键继续传递, 关闭时释放 grab 以免残留键盘抓取 (issue #1 P2-1)
        try {
            const grab = Main.pushModal(this._container, {actionMode: Shell.ActionMode.NORMAL});
            if (grab.get_seat_state() === Clutter.GrabState.ALL)
                this._grab = grab;
            else
                Main.popModal(grab);
        } catch (e) {
            console.warn(`[gradia-capture] OCR panel could not grab the keyboard: ${e.message}`);
        }

        // 在面板容器上处理按键: pushModal 抓取键盘后, Clutter 的事件链从抓取者 (本面板)
        // 开始, 不会经过 stage, 所以不能再依赖 global.stage 的捕获; 挂在容器上,
        // 即使焦点在正文 ClutterText 上 (它会消费按键) 也能先一步收到 Esc / Ctrl+C
        this._stageCaptureId = this._container.connect('captured-event', (_actor, event) => {
            if (this._destroyed || event.type() !== Clutter.EventType.KEY_PRESS)
                return Clutter.EVENT_PROPAGATE;
            const symbol = event.get_key_symbol();
            if (symbol === Clutter.KEY_Escape) {
                this.destroy();
                return Clutter.EVENT_STOP;
            }
            const control = (event.get_state() & Clutter.ModifierType.CONTROL_MASK) !== 0;
            if (control && (symbol === Clutter.KEY_c || symbol === Clutter.KEY_C)) {
                if (this._copyCurrentSelection())
                    return Clutter.EVENT_STOP;
            }
            return Clutter.EVENT_PROPAGATE;
        });
    }

    _workArea() {
        const monitor = Main.layoutManager.primaryMonitor;
        if (!monitor)
            return {x: 0, y: 0, width: 1280, height: 800};
        try {
            const area = Main.layoutManager.getWorkAreaForMonitor(monitor.index ?? 0);
            if (area && area.width > 0 && area.height > 0)
                return area;
        } catch (e) {
            // 旧版 shell 没有这个 API 时退回整个显示器
        }
        return {x: monitor.x, y: monitor.y, width: monitor.width, height: monitor.height};
    }

    _readSavedPosition() {
        if (!this._settings)
            return null;
        try {
            const [x, y] = this._settings.get_value('ocr-panel-position').deep_unpack();
            if (x >= 0 && y >= 0)
                return {x, y};
        } catch (e) {
            console.warn(`[gradia-capture] OCR panel could not read its saved position: ${e.message}`);
        }
        return null;
    }

    _targetPosition(panelWidth, panelHeight) {
        const work = this._workArea();
        let x = work.x + Math.round((work.width - panelWidth) / 2);
        let y = work.y + Math.round(work.height * PANEL_TOP_RATIO);
        if (this._savedPosition) {
            x = work.x + this._savedPosition.x;
            y = work.y + this._savedPosition.y;
        }
        return this._clampPosition(x, y, panelWidth, panelHeight);
    }

    _clampPosition(x, y, panelWidth, panelHeight) {
        const work = this._workArea();
        const maxX = work.x + Math.max(0, work.width - panelWidth);
        const maxY = work.y + Math.max(0, work.height - panelHeight);
        return {
            x: Math.min(Math.max(x, work.x), maxX),
            y: Math.min(Math.max(y, work.y), maxY),
        };
    }

    _saveCurrentPosition() {
        if (!this._settings || !this._container)
            return;
        const work = this._workArea();
        const x = Math.max(0, this._container.x - work.x);
        const y = Math.max(0, this._container.y - work.y);
        this._savedPosition = {x, y};
        try {
            this._settings.set_value('ocr-panel-position', new GLib.Variant('(ii)', [x, y]));
        } catch (e) {
            console.warn(`[gradia-capture] OCR panel could not save its position: ${e.message}`);
        }
    }

    destroy() {
        if (this._destroyed)
            return;
        this._destroyed = true;

        if (this._stageCaptureId && this._container) {
            this._container.disconnect(this._stageCaptureId);
            this._stageCaptureId = 0;
        }
        this._drag = null;
        if (this._grab) {
            try {
                Main.popModal(this._grab);
            } catch (e) {
                console.warn(`[gradia-capture] OCR panel failed to release the keyboard grab: ${e.message}`);
            }
            this._grab = null;
        }

        if (_activePanel === this)
            _activePanel = null;

        for (const [obj, id] of this._signalIds)
            obj.disconnect(id);
        this._signalIds = [];

        for (const selector of this._selectors)
            selector.destroy();
        this._selectors = [];

        const onClose = this._onClose;
        this._onClose = null;
        if (onClose) {
            try {
                onClose();
            } catch (e) {
                console.warn(`[gradia-capture] OCR panel onClose failed: ${e.message}`);
            }
        }

        if (!this._container)
            return;
        const container = this._container;
        this._container = null;

        container.ease({
            y: container.y - 20,
            opacity: 0,
            duration: ANIMATION_TIME,
            mode: Clutter.AnimationMode.EASE_IN_QUAD,
            onStopped: () => {
                Main.layoutManager.removeChrome(container);
                container.destroy();
            },
        });
    }
}

export function showOcrToast(options = {}) {
    destroyOcrToast();
    _activePanel = new OcrResultPanel(options);
}

export function destroyOcrToast() {
    _activePanel?.destroy();
    _activePanel = null;
}

// OCR/翻译期间的轻量提示: 截图界面关闭后立即出现, 让用户知道正在识别, 而不是干等.
export function showOcrBusyToast(message = null) {
    destroyOcrBusyToast();

    const container = new St.BoxLayout({
        vertical: false,
        reactive: false,
        style: `
            spacing: 10px;
            padding: 10px 18px;
            border-radius: 9999px;
            background-color: rgba(0, 0, 0, 0.78);
            color: #ffffff;
            box-shadow: 0 2px 10px rgba(0, 0, 0, 0.35);
        `,
    });

    const spinner = new Animation.Spinner(16, {animate: true});
    spinner.play();
    container.add_child(spinner);
    container.add_child(new St.Label({
        text: message ?? _('Recognizing text…'),
        y_align: Clutter.ActorAlign.CENTER,
        style: 'font-size: 13px; font-weight: bold;',
    }));

    Main.layoutManager.addChrome(container);

    const monitor = Main.layoutManager.primaryMonitor;
    if (monitor) {
        const [, width] = container.get_preferred_width(-1);
        const [, height] = container.get_preferred_height(width);
        container.set_position(
            monitor.x + Math.round((monitor.width - width) / 2),
            monitor.y + monitor.height - height - 120);
    }

    container.opacity = 0;
    container.show();
    container.ease({
        opacity: 255,
        duration: 120,
        mode: Clutter.AnimationMode.EASE_OUT_CUBIC,
    });

    _busyToast = container;
}

export function destroyOcrBusyToast() {
    if (!_busyToast)
        return;
    const container = _busyToast;
    _busyToast = null;
    Main.layoutManager.removeChrome(container);
    container.destroy();
}
