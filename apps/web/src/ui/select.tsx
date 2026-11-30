import {
  Children,
  isValidElement,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
} from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';
import { Check, ChevronDown, Search } from 'lucide-react';

/**
 * Dishari's one select control (docs/design-system.md, "Select"): a button with role="combobox"
 * that opens a floating listbox. It replaces every native <select>, so dropdowns look and behave
 * the same in both languages, both themes and every dashboard.
 *
 *  - Keyboard: ↑/↓ move, Home/End jump, Enter or Space choose, Esc closes, Tab moves on (closing
 *    the list), letters jump to the next matching option; with a filter box they filter instead.
 *  - The list is portalled to <body> (or the open <dialog>, which sits in the top layer) with
 *    `position: fixed`, so cards, tables and scroll containers never clip it. It flips above the
 *    trigger when there is no room below and follows scrolling and resizing.
 *  - A hidden input carries `name` and the value for forms that read FormData.
 */
export interface SelectOption {
  value: string;
  label: string;
  disabled?: boolean;
  /** Small second line under the label. */
  hint?: string;
}

export interface SelectProps {
  value: string;
  options: SelectOption[];
  onChange: (value: string) => void;
  id?: string;
  name?: string;
  disabled?: boolean;
  loading?: boolean;
  placeholder?: string;
  /** Filter box at the top of the list. 'auto' (default) shows it for more than 8 options. */
  searchable?: boolean | 'auto';
  emptyText?: string;
  /** Element before the value, such as a status dot. */
  leading?: ReactNode;
  variant?: 'field' | 'pill' | 'compact';
  className?: string;
  'aria-label'?: string;
  'aria-labelledby'?: string;
  'aria-describedby'?: string;
  'aria-invalid'?: boolean | 'true' | 'false';
}

const GAP = 6;
const MAX_LIST = 320;
const AUTO_SEARCH = 8;

interface Placement {
  top: number;
  left: number;
  width: number;
  maxHeight: number;
  above: boolean;
}

function place(trigger: HTMLElement): Placement {
  const r = trigger.getBoundingClientRect();
  const vh = window.innerHeight;
  const vw = document.documentElement.clientWidth;
  const below = vh - r.bottom - GAP - 8;
  const aboveSpace = r.top - GAP - 8;
  const above = below < Math.min(MAX_LIST, 200) && aboveSpace > below;
  const maxHeight = Math.max(120, Math.min(MAX_LIST, above ? aboveSpace : below));
  const width = Math.min(Math.max(r.width, 200), vw - 16);
  const left = Math.min(Math.max(8, r.left), vw - width - 8);
  return { top: above ? r.top - GAP : r.bottom + GAP, left, width, maxHeight, above };
}

/** Plain text of an <option>'s children (strings, numbers and nested elements). */
function textOf(node: ReactNode): string {
  let out = '';
  Children.forEach(node, (c) => {
    if (typeof c === 'string' || typeof c === 'number') out += String(c);
    else if (isValidElement<{ children?: ReactNode }>(c)) out += textOf(c.props.children);
  });
  return out;
}

/** Reads <option> children (the SelectField API every form already uses) into options. */
export function optionsFromChildren(children: ReactNode): SelectOption[] {
  const out: SelectOption[] = [];
  Children.forEach(children, (child) => {
    if (!isValidElement<{ value?: string | number; children?: ReactNode; disabled?: boolean }>(child)) return;
    if (child.type === 'option') {
      const label = textOf(child.props.children);
      out.push({ value: child.props.value !== undefined ? String(child.props.value) : label, label, disabled: !!child.props.disabled });
    } else if (child.props.children) out.push(...optionsFromChildren(child.props.children));
  });
  return out;
}

export function Select({
  value,
  options,
  onChange,
  id,
  name,
  disabled = false,
  loading = false,
  placeholder,
  searchable = 'auto',
  emptyText,
  leading,
  variant = 'field',
  className,
  ...aria
}: SelectProps) {
  const { t } = useTranslation();
  const autoId = useId();
  const triggerId = id ?? `sel-${autoId.replace(/:/g, '')}`;
  const listId = `${triggerId}-list`;
  const triggerRef = useRef<HTMLButtonElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(-1);
  const [query, setQuery] = useState('');
  const [pos, setPos] = useState<Placement | null>(null);
  const typeahead = useRef({ text: '', at: 0 });

  const withSearch = searchable === true || (searchable === 'auto' && options.length > AUTO_SEARCH);
  const filtered = useMemo(() => {
    const q = query.trim().toLocaleLowerCase();
    return q ? options.filter((o) => o.label.toLocaleLowerCase().includes(q) || o.value.toLocaleLowerCase().includes(q)) : options;
  }, [options, query]);
  const selected = options.find((o) => o.value === value) ?? null;
  const optionId = useCallback((i: number) => `${listId}-o${i}`, [listId]);

  const close = useCallback((refocus = true) => {
    setOpen(false);
    setQuery('');
    setPos(null);
    if (refocus) triggerRef.current?.focus({ preventScroll: true });
  }, []);

  const openList = useCallback(() => {
    if (disabled || loading) return;
    const i = options.findIndex((o) => o.value === value);
    setActive(i >= 0 ? i : options.findIndex((o) => !o.disabled));
    setOpen(true);
  }, [disabled, loading, options, value]);

  const choose = (o: SelectOption | undefined) => {
    if (!o || o.disabled) return;
    if (o.value !== value) onChange(o.value);
    close();
  };

  const move = (delta: 1 | -1, from = active) => {
    if (filtered.length === 0) return;
    let i = from;
    for (let step = 0; step < filtered.length; step++) {
      i = (i + delta + filtered.length) % filtered.length;
      if (!filtered[i]?.disabled) {
        setActive(i);
        return;
      }
    }
  };

  // Position on open, and while the page scrolls or resizes underneath.
  useLayoutEffect(() => {
    if (!open || !triggerRef.current) return;
    const update = () => {
      if (triggerRef.current) setPos(place(triggerRef.current));
    };
    update();
    window.addEventListener('resize', update);
    window.addEventListener('scroll', update, true);
    return () => {
      window.removeEventListener('resize', update);
      window.removeEventListener('scroll', update, true);
    };
  }, [open]);

  // A click or tap outside closes the list without pulling focus back (the user went elsewhere).
  useEffect(() => {
    if (!open) return;
    const onDown = (e: PointerEvent) => {
      const target = e.target as Node;
      if (triggerRef.current?.contains(target) || listRef.current?.contains(target)) return;
      close(false);
    };
    document.addEventListener('pointerdown', onDown, true);
    return () => document.removeEventListener('pointerdown', onDown, true);
  }, [open, close]);

  useEffect(() => {
    if (open && withSearch) requestAnimationFrame(() => searchRef.current?.focus({ preventScroll: true }));
  }, [open, withSearch]);

  // Keep the active option in view while moving with the keyboard.
  useEffect(() => {
    if (open && active >= 0) document.getElementById(optionId(active))?.scrollIntoView?.({ block: 'nearest' });
  }, [open, active, optionId]);

  const onQuery = (next: string) => {
    setQuery(next);
    const q = next.trim().toLocaleLowerCase();
    const list = q ? options.filter((o) => o.label.toLocaleLowerCase().includes(q) || o.value.toLocaleLowerCase().includes(q)) : options;
    setActive(list.findIndex((o) => !o.disabled));
  };

  const onKey = (e: ReactKeyboardEvent) => {
    if (disabled || loading) return;
    switch (e.key) {
      case 'ArrowDown':
        e.preventDefault();
        if (!open) openList();
        else move(1);
        return;
      case 'ArrowUp':
        e.preventDefault();
        if (!open) openList();
        else move(-1);
        return;
      case 'Home':
        if (!open) return;
        e.preventDefault();
        move(1, -1);
        return;
      case 'End':
        if (!open) return;
        e.preventDefault();
        move(-1, filtered.length);
        return;
      case 'Enter':
        e.preventDefault();
        if (open) choose(filtered[active]);
        else openList();
        return;
      case ' ':
        if (open && withSearch) return; // a space typed into the filter
        e.preventDefault();
        if (open) choose(filtered[active]);
        else openList();
        return;
      case 'Escape':
        if (!open) return;
        e.preventDefault();
        e.stopPropagation();
        close();
        return;
      case 'Tab':
        if (open) close(false);
        return;
      default:
        // Type-ahead without a filter box: jump to the next label starting with what was typed.
        if (!withSearch && e.key.length === 1 && !e.ctrlKey && !e.metaKey && !e.altKey) {
          const now = Date.now();
          const ta = typeahead.current;
          ta.text = now - ta.at > 700 ? e.key.toLocaleLowerCase() : ta.text + e.key.toLocaleLowerCase();
          ta.at = now;
          const start = open ? active : options.findIndex((o) => o.value === value);
          const n = options.length;
          for (let step = 1; step <= n; step++) {
            const i = (start + step + n) % n;
            const o = options[i];
            if (o && !o.disabled && o.label.toLocaleLowerCase().startsWith(ta.text)) {
              if (open) setActive(i);
              else if (o.value !== value) onChange(o.value);
              break;
            }
          }
        }
    }
  };

  const display = loading ? t('app.loading') : (selected?.label ?? placeholder ?? t('select.placeholder'));
  const listStyle: CSSProperties = pos
    ? { top: pos.above ? undefined : pos.top, bottom: pos.above ? window.innerHeight - pos.top : undefined, left: pos.left, width: pos.width, maxHeight: pos.maxHeight }
    : { visibility: 'hidden' };
  const host = open ? (triggerRef.current?.closest('dialog') ?? document.body) : null;

  return (
    <div className={`select select-${variant}${className ? ` ${className}` : ''}`} data-open={open || undefined} data-disabled={disabled || undefined}>
      <button
        ref={triggerRef}
        id={triggerId}
        type="button"
        role="combobox"
        className="select-trigger"
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls={listId}
        aria-activedescendant={open && !withSearch && active >= 0 ? optionId(active) : undefined}
        aria-busy={loading || undefined}
        aria-label={aria['aria-label']}
        aria-labelledby={aria['aria-labelledby']}
        aria-describedby={aria['aria-describedby']}
        aria-invalid={aria['aria-invalid']}
        disabled={disabled}
        onClick={() => (open ? close() : openList())}
        onKeyDown={onKey}
      >
        {leading}
        <span className={`select-value${selected ? '' : ' is-placeholder'}`}>{display}</span>
        {loading ? <span className="spinner select-spinner" aria-hidden /> : <ChevronDown className="select-chevron" size={18} aria-hidden />}
      </button>
      {name !== undefined && <input type="hidden" name={name} value={value} />}
      {host &&
        createPortal(
          <div ref={listRef} className="select-pop" data-above={pos?.above || undefined} style={listStyle} onKeyDown={withSearch ? onKey : undefined}>
            {withSearch && (
              <div className="select-search">
                <Search size={16} aria-hidden />
                <input
                  ref={searchRef}
                  type="search"
                  role="combobox"
                  aria-expanded
                  aria-controls={listId}
                  aria-autocomplete="list"
                  aria-activedescendant={active >= 0 ? optionId(active) : undefined}
                  aria-label={t('select.search')}
                  placeholder={t('select.search')}
                  value={query}
                  onChange={(e) => onQuery(e.target.value)}
                  autoComplete="off"
                  spellCheck={false}
                />
              </div>
            )}
            <div
              id={listId}
              role="listbox"
              className="select-list"
              aria-labelledby={aria['aria-labelledby']}
              aria-label={aria['aria-labelledby'] ? undefined : aria['aria-label']}
              tabIndex={-1}
            >
              {filtered.length === 0 ? (
                <div className="select-empty" role="presentation">
                  {emptyText ?? (query ? t('select.noMatch') : t('select.empty'))}
                </div>
              ) : (
                filtered.map((o, i) => {
                  const isSelected = o.value === value;
                  return (
                    <div
                      key={`${o.value}-${i}`}
                      id={optionId(i)}
                      role="option"
                      aria-selected={isSelected}
                      aria-disabled={o.disabled || undefined}
                      className="select-option"
                      data-active={i === active || undefined}
                      onPointerMove={() => {
                        if (!o.disabled && i !== active) setActive(i);
                      }}
                      onMouseDown={(e) => e.preventDefault()}
                      onClick={() => choose(o)}
                    >
                      <span className="select-option-text">
                        <span className="select-option-label">{o.label}</span>
                        {o.hint && <span className="select-option-hint">{o.hint}</span>}
                      </span>
                      {isSelected && <Check size={16} className="select-check" aria-hidden />}
                    </div>
                  );
                })
              )}
            </div>
          </div>,
          host,
        )}
    </div>
  );
}
