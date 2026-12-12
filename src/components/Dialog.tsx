import {
  createContext,
  useContext,
  useId,
  useLayoutEffect,
  useRef,
  type ReactNode,
  type RefObject,
} from 'react';
import { createPortal } from 'react-dom';

// The page behind the active layer is inert, including its recovery button.
export const DialogNotice = createContext<ReactNode>(null);
export function ModalNotice() {
  return useContext(DialogNotice);
}

const stack: HTMLElement[] = [];
const originalInert = new Map<HTMLElement, boolean>();
let originalOverflow = '';
let firstTrigger: HTMLElement | null = null;

function updateModalLayers() {
  const top = stack.at(-1);
  if (!top) {
    for (const [root, inert] of originalInert) root.inert = inert;
    originalInert.clear();
    document.body.style.overflow = originalOverflow;
    return;
  }
  document.body.style.overflow = 'hidden';
  for (const root of document.body.children) {
    if (!(root instanceof HTMLElement) || root.matches('[data-ui-toast]')) continue;
    if (!originalInert.has(root)) originalInert.set(root, root.inert);
    root.inert = Boolean(originalInert.get(root) || !root.contains(top));
  }
}
export function useModalLayer(
  ref: RefObject<HTMLElement | null>,
  onClose: () => void,
) {
  const close = useRef(onClose);
  close.current = onClose;
  useLayoutEffect(() => {
    const surface = ref.current;
    if (!surface) return;
    const trigger = document.activeElement as HTMLElement | null;
    if (!stack.length) {
      firstTrigger = trigger;
      originalOverflow = document.body.style.overflow;
    }
    stack.push(surface);
    updateModalLayers();
    const focusable = () =>
      [
        ...surface.querySelectorAll<HTMLElement>(
          'button:not(:disabled),input:not(:disabled),select:not(:disabled),textarea:not(:disabled),a[href],[tabindex="0"]',
        ),
      ].filter((el) => !el.hidden && !el.closest('[hidden]'));
    (focusable()[0] ?? surface).focus();
    const key = (e: KeyboardEvent) => {
      if (stack.at(-1) !== surface) return;
      if (e.key === 'Escape') {
        if (e.target instanceof Element && e.target.closest('[data-inline-escape]')) return;
        e.preventDefault();
        e.stopImmediatePropagation();
        close.current();
      }
      if (e.key === 'Tab') {
        const items = focusable(),
          first = items[0],
          last = items.at(-1);
        if (!first) {
          e.preventDefault();
          surface.focus();
        } else if (
          e.shiftKey &&
          (document.activeElement === first ||
            !surface.contains(document.activeElement))
        ) {
          e.preventDefault();
          last?.focus();
        } else if (
          !e.shiftKey &&
          (document.activeElement === last ||
            !surface.contains(document.activeElement))
        ) {
          e.preventDefault();
          first.focus();
        }
      }
    };
    document.addEventListener('keydown', key, true);
    return () => {
      document.removeEventListener('keydown', key, true);
      const wasTop = stack.at(-1) === surface;
      stack.splice(stack.indexOf(surface), 1);
      updateModalLayers();
      const top = stack.at(-1);
      if (!top) {
        if (firstTrigger?.isConnected) firstTrigger.focus({ preventScroll: true });
        firstTrigger = null;
      } else if (wasTop) {
        (trigger?.isConnected && top.contains(trigger) ? trigger : top).focus({ preventScroll: true });
      }
    };
  }, [ref]);
}
export function Dialog({
  title,
  children,
  onClose,
  actions,
  size = 'default',
}: {
  title: string;
  children: ReactNode;
  onClose: () => void;
  actions?: ReactNode;
  size?: 'default' | 'wide';
}) {
  const ref = useRef<HTMLElement>(null),
    id = useId();
  useModalLayer(ref, onClose);
  const notice = useContext(DialogNotice);
  return createPortal(
    <div
      className="modal-backdrop"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <section
        ref={ref}
        tabIndex={-1}
        role="dialog"
        aria-modal="true"
        aria-labelledby={id}
        className={`modal-surface${size === 'wide' ? ' modal-wide' : ''}`}
      >
        <div className="modal-heading">
          <h2 id={id}>{title}</h2>
          <button className="close" aria-label="Закрыть окно" onClick={onClose}>
            ×
          </button>
        </div>
        <div className="modal-body">{children}</div>
        {(actions || notice) && <div className="modal-actions">{notice}{actions}</div>}
      </section>
    </div>,
    document.body,
  );
}
