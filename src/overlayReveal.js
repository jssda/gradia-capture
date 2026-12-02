import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';

// 按住 Ctrl 后多久进入透视; 避免截图时按 Ctrl 快捷键出现闪烁
const HOLD_DELAY_MS = 250;
const FADE_MS = 160;
const REVEAL_OPACITY = 64;
const DRAG_OPACITY = 100;
const NORMAL_OPACITY = 255;

// 递归遍历 actor 自身与全部后代
function forEachActor(actor, callback) {
    callback(actor);
    for (let child = actor.get_first_child(); child; child = child.get_next_sibling())
        forEachActor(child, callback);
}

// 长按 Ctrl 时让截图界面的浮层变淡并让出鼠标:
// 浮层仍需保持可见, 所以只降低不透明度, 同时递归取消 reactive 让事件落到下层遮罩;
// 不改变任何工具状态, 松开 Ctrl 后原样恢复
export class OverlayReveal {
    constructor({getChrome, onReveal = null}) {
        this._getChrome = getChrome;
        this._onReveal = onReveal;
        this._active = false;
        this._ctrlDown = false;
        this._dragging = false;
        this._holdId = 0;
        this._keyPressId = 0;
        this._keyReleaseId = 0;
        this._stageCaptureId = 0;
        this._dragStartId = 0;
        this._dragEndId = 0;
        this._savedReactive = new Map();
        this._dimmed = [];
        this._seen = new Set();
        this._destroyed = false;
    }

    attach() {
        const ui = Main.screenshotUI;
        this._keyPressId = ui.connect('key-press-event', (_actor, event) => this._onKeyPress(event));
        this._keyReleaseId = ui.connect('key-release-event', (_actor, event) => this._onKeyRelease(event));
        // 没有 modal grab 时按键不经过 screenshotUI 的 key-release, 用 stage 捕获兜底;
        // 有 grab 时由上面的 key-release 处理, 两边只做一次状态切换
        this._stageCaptureId = global.stage.connect('captured-event', (_stage, event) => {
            if (event.type() === Clutter.EventType.KEY_RELEASE &&
                this._isControlKey(event.get_key_symbol()))
                this._onKeyRelease(event);
            return Clutter.EVENT_PROPAGATE;
        });

        const selector = ui._areaSelector;
        if (selector) {
            this._dragStartId = selector.connect('drag-started', () => this._onDragStarted());
            this._dragEndId = selector.connect('drag-ended', () => this._onDragEnded());
        }
    }

    detach() {
        const ui = Main.screenshotUI;
        if (this._keyPressId) {
            ui.disconnect(this._keyPressId);
            this._keyPressId = 0;
        }
        if (this._keyReleaseId) {
            ui.disconnect(this._keyReleaseId);
            this._keyReleaseId = 0;
        }
        if (this._stageCaptureId) {
            global.stage.disconnect(this._stageCaptureId);
            this._stageCaptureId = 0;
        }
        if (this._dragStartId) {
            ui._areaSelector?.disconnect(this._dragStartId);
            this._dragStartId = 0;
        }
        if (this._dragEndId) {
            ui._areaSelector?.disconnect(this._dragEndId);
            this._dragEndId = 0;
        }

        this._clearHold();
        this._ctrlDown = false;
        this._dragging = false;
        if (this._active)
            this._deactivate();
        this._destroyed = true;
    }

    _isControlKey(symbol) {
        return symbol === Clutter.KEY_Control_L || symbol === Clutter.KEY_Control_R;
    }

    _onKeyPress(event) {
        if (!this._isControlKey(event.get_key_symbol()) || this._ctrlDown)
            return Clutter.EVENT_PROPAGATE;

        this._ctrlDown = true;
        this._clearHold();
        this._holdId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, HOLD_DELAY_MS, () => {
            this._holdId = 0;
            if (this._ctrlDown)
                this._activate();
            return GLib.SOURCE_REMOVE;
        });
        return Clutter.EVENT_PROPAGATE;
    }

    _onKeyRelease(event) {
        if (!this._isControlKey(event.get_key_symbol()))
            return Clutter.EVENT_PROPAGATE;
        if (!this._ctrlDown && !this._active)
            return Clutter.EVENT_PROPAGATE;

        this._ctrlDown = false;
        this._clearHold();
        if (this._active)
            this._deactivate();
        return Clutter.EVENT_PROPAGATE;
    }

    _clearHold() {
        if (!this._holdId)
            return;
        GLib.source_remove(this._holdId);
        this._holdId = 0;
    }

    _onDragStarted() {
        this._dragging = true;
        if (!this._active)
            return;
        // shell 与扩展在拖选开始时会把浮层淡到 100, 按住 Ctrl 时应保持透视值
        for (const {actor} of this._dimmed)
            this._easeOpacity(actor, REVEAL_OPACITY);
    }

    _onDragEnded() {
        this._dragging = false;
        if (!this._active)
            return;
        for (const {actor} of this._dimmed)
            this._easeOpacity(actor, REVEAL_OPACITY);
    }

    _activate() {
        if (this._active || this._destroyed)
            return;
        this._active = true;
        this._savedReactive = new Map();
        this._dimmed = [];
        this._seen = new Set();

        for (const item of this._getChrome()) {
            if (!item?.actor)
                continue;
            this._captureReactive(item.actor);
            this._dimmed.push({
                actor: item.actor,
                saved: item.actor.opacity,
                dimOnDrag: !!item.dimOnDrag,
            });
            this._easeOpacity(item.actor, REVEAL_OPACITY);
        }

        this._onReveal?.(true);
    }

    _deactivate() {
        if (!this._active)
            return;
        this._active = false;

        // 按住期间被销毁的 actor 已由 destroy 回调移出 Map, 这里只会处理仍存活的节点
        for (const [actor, entry] of this._savedReactive) {
            if (entry.destroyId) {
                try {
                    actor.disconnect(entry.destroyId);
                } catch (e) {
                    // 忽略已失效的连接
                }
            }
            try {
                actor.reactive = entry.reactive;
            } catch (e) {
                // 忽略失效的 actor
            }
        }
        this._savedReactive.clear();
        this._seen = new Set();

        for (const {actor, saved, dimOnDrag} of this._dimmed)
            this._restoreOpacity(actor, saved, dimOnDrag);
        this._dimmed = [];

        this._onReveal?.(false);
    }

    _captureReactive(actor) {
        forEachActor(actor, child => {
            if (this._seen.has(child))
                return;
            this._seen.add(child);
            const entry = {reactive: child.reactive, destroyId: 0};
            entry.destroyId = child.connect('destroy', () => this._savedReactive.delete(child));
            this._savedReactive.set(child, entry);
            child.reactive = false;
        });
    }

    _restoreOpacity(actor, saved, dimOnDrag) {
        if (!actor)
            return;
        if (dimOnDrag) {
            this._easeOpacity(actor, this._dragging ? DRAG_OPACITY : NORMAL_OPACITY);
            return;
        }
        // 已经被自己的动画接管 (例如拖选开始时提示文字正在淡出) 时不要覆盖
        if (actor.opacity !== REVEAL_OPACITY && actor.opacity !== saved)
            return;
        this._easeOpacity(actor, saved);
    }

    _easeOpacity(actor, opacity) {
        actor.ease({
            opacity,
            duration: FADE_MS,
            mode: Clutter.AnimationMode.EASE_OUT_QUAD,
        });
    }
}
