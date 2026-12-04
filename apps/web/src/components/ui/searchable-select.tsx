import { Check, ChevronDown, Search, X } from "lucide-react";
import * as React from "react";
import { createPortal } from "react-dom";
import { cn } from "@/lib/utils";

export interface SearchableSelectOption {
  value: string;
  label: string;
  description?: string;
  keywords?: string;
  testId?: string;
}

export interface SearchableSelectFooterAction {
  label: string;
  testId?: string;
  onSelect: () => void;
}

export interface SearchableSelectProps {
  id?: string;
  ariaLabel?: string;
  testId?: string;
  value: string;
  onValueChange: (value: string) => void;
  options: readonly SearchableSelectOption[];
  placeholder?: string;
  searchPlaceholder?: string;
  emptyText?: string;
  disabled?: boolean;
  triggerClassName?: string;
  contentClassName?: string;
  footerAction?: SearchableSelectFooterAction;
}

export function filterSearchableOptions<T extends SearchableSelectOption>(
  options: readonly T[],
  rawQuery: string
): T[] {
  const normalized = rawQuery.trim().toLowerCase();
  if (!normalized) {
    return [...options];
  }
  const tokens = normalized.split(/\s+/).filter(Boolean);
  if (tokens.length === 0) {
    return [...options];
  }

  const scored: Array<{ option: T; rank: number; index: number }> = [];
  for (let index = 0; index < options.length; index++) {
    const option = options[index];
    const labelLower = option.label.toLowerCase();
    const valueLower = option.value.toLowerCase();
    const descLower = (option.description ?? "").toLowerCase();
    const keywordsLower = (option.keywords ?? "").toLowerCase();
    const haystack = `${labelLower}\n${valueLower}\n${descLower}\n${keywordsLower}`;

    let allMatch = true;
    for (const tok of tokens) {
      if (!haystack.includes(tok)) {
        allMatch = false;
        break;
      }
    }
    if (!allMatch) {
      continue;
    }

    let rank = 3;
    if (labelLower === normalized || valueLower === normalized) {
      rank = 0;
    } else if (labelLower.startsWith(normalized) || valueLower.startsWith(normalized)) {
      rank = 1;
    } else if (labelLower.includes(normalized) || valueLower.includes(normalized)) {
      rank = 2;
    }
    scored.push({ option, rank, index });
  }

  scored.sort((a, b) => (a.rank !== b.rank ? a.rank - b.rank : a.index - b.index));
  return scored.map((entry) => entry.option);
}

interface FloatingPosition {
  left: number;
  width: number;
  top?: number;
  bottom?: number;
  maxHeight: number;
}

export function SearchableSelect({
  id,
  ariaLabel,
  testId,
  value,
  onValueChange,
  options,
  placeholder = "请选择",
  searchPlaceholder = "输入关键词筛选...",
  emptyText = "无匹配选项",
  disabled = false,
  triggerClassName,
  contentClassName,
  footerAction
}: SearchableSelectProps) {
  const triggerRef = React.useRef<HTMLButtonElement | null>(null);
  const popoverRef = React.useRef<HTMLDivElement | null>(null);
  const searchInputRef = React.useRef<HTMLInputElement | null>(null);
  const listId = React.useId();

  const [open, setOpen] = React.useState(false);
  const [query, setQuery] = React.useState("");
  const [activeIndex, setActiveIndex] = React.useState(0);
  const [pos, setPos] = React.useState<FloatingPosition | null>(null);

  const selectedOption = React.useMemo(
    () => options.find((opt) => opt.value === value) ?? null,
    [options, value]
  );

  const filteredOptions = React.useMemo(
    () => filterSearchableOptions(options, query),
    [options, query]
  );

  const updatePosition = React.useCallback(() => {
    const triggerEl = triggerRef.current;
    if (!triggerEl || typeof window === "undefined") {
      return;
    }
    const rect = triggerEl.getBoundingClientRect();
    const viewportW = window.innerWidth;
    const viewportH = window.innerHeight;
    const margin = 8;
    const gap = 4;

    const minWidth = Math.max(rect.width, 220);
    const maxAllowedWidth = Math.max(180, viewportW - margin * 2);
    const width = Math.min(minWidth, maxAllowedWidth);
    const left = Math.max(margin, Math.min(rect.left, viewportW - width - margin));

    const spaceBelow = viewportH - rect.bottom - margin - gap;
    const spaceAbove = rect.top - margin - gap;
    const openUp = spaceBelow < 240 && spaceAbove > spaceBelow;
    const maxHeight = Math.max(140, Math.min(320, openUp ? spaceAbove : spaceBelow));

    if (openUp) {
      setPos({
        left,
        width,
        bottom: viewportH - rect.top + gap,
        maxHeight
      });
    } else {
      setPos({
        left,
        width,
        top: rect.bottom + gap,
        maxHeight
      });
    }
  }, []);

  React.useEffect(() => {
    if (!open) {
      setQuery("");
      return;
    }
    updatePosition();
    const selectedIdx = filteredOptions.findIndex((opt) => opt.value === value);
    setActiveIndex(selectedIdx >= 0 ? selectedIdx : 0);

    const rafId = window.requestAnimationFrame(() => {
      searchInputRef.current?.focus();
    });

    const handleReposition = () => updatePosition();
    const handlePointerDown = (ev: MouseEvent | PointerEvent) => {
      const target = ev.target as Node | null;
      if (!target) return;
      if (triggerRef.current?.contains(target) || popoverRef.current?.contains(target)) {
        return;
      }
      setOpen(false);
    };
    const handleKeyDown = (ev: KeyboardEvent) => {
      if (ev.key === "Escape") {
        setOpen(false);
        triggerRef.current?.focus();
      }
    };

    window.addEventListener("resize", handleReposition);
    window.addEventListener("scroll", handleReposition, true);
    document.addEventListener("pointerdown", handlePointerDown);
    document.addEventListener("keydown", handleKeyDown);
    return () => {
      window.cancelAnimationFrame(rafId);
      window.removeEventListener("resize", handleReposition);
      window.removeEventListener("scroll", handleReposition, true);
      document.removeEventListener("pointerdown", handlePointerDown);
      document.removeEventListener("keydown", handleKeyDown);
    };
  }, [open, updatePosition]);

  React.useEffect(() => {
    if (!open) return;
    if (filteredOptions.length === 0) {
      setActiveIndex(-1);
      return;
    }
    setActiveIndex((prev) => {
      if (prev >= 0 && prev < filteredOptions.length) {
        return prev;
      }
      return 0;
    });
  }, [filteredOptions.length, open]);

  function selectOption(optValue: string) {
    onValueChange(optValue);
    setOpen(false);
    triggerRef.current?.focus();
  }

  function handleSearchKeyDown(e: React.KeyboardEvent<HTMLInputElement>) {
    const native = e.nativeEvent;
    if (native.isComposing || native.keyCode === 229) {
      return;
    }
    if (e.key === "ArrowDown") {
      e.preventDefault();
      if (filteredOptions.length > 0) {
        setActiveIndex((prev) => (prev + 1) % filteredOptions.length);
      }
      return;
    }
    if (e.key === "ArrowUp") {
      e.preventDefault();
      if (filteredOptions.length > 0) {
        setActiveIndex((prev) => (prev - 1 + filteredOptions.length) % filteredOptions.length);
      }
      return;
    }
    if (e.key === "Enter") {
      e.preventDefault();
      if (activeIndex >= 0 && activeIndex < filteredOptions.length) {
        selectOption(filteredOptions[activeIndex].value);
      } else if (filteredOptions.length === 1) {
        selectOption(filteredOptions[0].value);
      }
      return;
    }
    if (e.key === "Escape") {
      e.preventDefault();
      setOpen(false);
      triggerRef.current?.focus();
    }
  }

  const showPortal = open && pos !== null && typeof document !== "undefined";

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        id={id}
        role="combobox"
        aria-label={ariaLabel}
        aria-expanded={open}
        aria-haspopup="listbox"
        aria-controls={open ? listId : undefined}
        data-testid={testId}
        disabled={disabled}
        onClick={() => {
          if (!disabled) {
            setOpen((prev) => !prev);
          }
        }}
        className={cn(
          "flex min-h-11 md:min-h-0 md:h-8 w-full items-center justify-between gap-1.5 rounded-[6px] border border-input bg-transparent px-2.5 py-1 text-left text-sm md:text-xs text-foreground focus:outline-none focus:ring-1 focus:ring-ring disabled:cursor-not-allowed disabled:opacity-50 cursor-pointer",
          !selectedOption && "text-muted-foreground",
          triggerClassName
        )}
      >
        <span className="truncate">{selectedOption ? selectedOption.label : placeholder}</span>
        <ChevronDown
          className="h-3.5 w-3.5 shrink-0 text-muted-foreground"
          strokeWidth={1.75}
          aria-hidden="true"
        />
      </button>

      {showPortal
        ? createPortal(
            <div
              ref={popoverRef}
              style={{
                position: "fixed",
                left: pos.left,
                width: pos.width,
                ...(pos.top !== undefined ? { top: pos.top } : {}),
                ...(pos.bottom !== undefined ? { bottom: pos.bottom } : {}),
                maxHeight: pos.maxHeight
              }}
              className={cn(
                "z-[80] flex flex-col overflow-hidden rounded-[6px] border border-border bg-popover text-popover-foreground shadow-lg",
                contentClassName
              )}
            >
              <div className="relative flex shrink-0 items-center border-b border-border px-2 py-1.5">
                <Search
                  className="pointer-events-none absolute left-4 h-3.5 w-3.5 text-muted-foreground"
                  strokeWidth={1.75}
                  aria-hidden="true"
                />
                <input
                  ref={searchInputRef}
                  type="text"
                  value={query}
                  onChange={(e) => {
                    setQuery(e.target.value);
                    setActiveIndex(0);
                  }}
                  onKeyDown={handleSearchKeyDown}
                  placeholder={searchPlaceholder}
                  aria-label={searchPlaceholder}
                  autoComplete="off"
                  autoCorrect="off"
                  autoCapitalize="none"
                  spellCheck={false}
                  enterKeyHint="search"
                  className="h-8 md:h-7 w-full rounded-[4px] border border-input bg-background/80 pl-7 pr-7 text-sm md:text-xs text-foreground placeholder:text-muted-foreground focus:outline-none focus:ring-1 focus:ring-ring"
                />
                {query ? (
                  <button
                    type="button"
                    aria-label="清空筛选"
                    onClick={() => {
                      setQuery("");
                      setActiveIndex(0);
                      searchInputRef.current?.focus();
                    }}
                    className="absolute right-3.5 inline-flex h-5 w-5 items-center justify-center rounded text-muted-foreground hover:text-foreground cursor-pointer"
                  >
                    <X className="h-3 w-3" strokeWidth={1.75} aria-hidden="true" />
                  </button>
                ) : null}
              </div>

              <div
                id={listId}
                role="listbox"
                aria-label={ariaLabel}
                className="min-h-0 flex-1 overflow-y-auto p-1"
              >
                {filteredOptions.length === 0 ? (
                  <div className="px-2 py-3 text-center text-xs text-muted-foreground">
                    {emptyText}
                  </div>
                ) : (
                  filteredOptions.map((opt, idx) => {
                    const isSelected = opt.value === value;
                    const isActive = idx === activeIndex;
                    return (
                      <button
                        key={opt.value}
                        type="button"
                        role="option"
                        aria-selected={isSelected}
                        data-testid={opt.testId}
                        onMouseEnter={() => setActiveIndex(idx)}
                        onClick={() => selectOption(opt.value)}
                        className={cn(
                          "relative flex min-h-10 md:min-h-0 w-full cursor-pointer select-none items-start rounded-[4px] py-2 md:py-1.5 pl-6 pr-2 text-left text-sm md:text-xs outline-none transition-colors duration-100",
                          (isActive || isSelected) && "bg-accent text-accent-foreground"
                        )}
                      >
                        <span className="absolute left-1.5 top-2.5 md:top-2 flex h-3.5 w-3.5 items-center justify-center">
                          {isSelected ? <Check className="h-3.5 w-3.5" strokeWidth={1.75} /> : null}
                        </span>
                        <span className="min-w-0 flex-1">
                          <span className="block truncate">{opt.label}</span>
                          {opt.description && opt.description !== opt.label ? (
                            <span className="block truncate font-mono text-[10px] text-muted-foreground">
                              {opt.description}
                            </span>
                          ) : null}
                        </span>
                      </button>
                    );
                  })
                )}
              </div>

              {footerAction ? (
                <div className="shrink-0 border-t border-border p-1">
                  <button
                    type="button"
                    data-testid={footerAction.testId}
                    onClick={() => {
                      setOpen(false);
                      footerAction.onSelect();
                    }}
                    className="flex min-h-9 md:min-h-0 w-full cursor-pointer items-center rounded-[4px] px-2 py-1.5 text-left text-xs text-muted-foreground hover:bg-accent hover:text-accent-foreground transition-colors duration-100"
                  >
                    {footerAction.label}
                  </button>
                </div>
              ) : null}
            </div>,
            document.body
          )
        : null}
    </>
  );
}
