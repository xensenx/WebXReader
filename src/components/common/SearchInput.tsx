/**
 * Debounced search input with clear button and optional session-only recent search dropdown.
 */

import {
  useState,
  useEffect,
  useId,
  useRef,
  useCallback,
  type ChangeEvent,
  type FocusEvent,
  type KeyboardEvent,
  type Ref,
} from 'react';
import { Clock, Search, X } from 'lucide-react';
import styles from './SearchInput.module.css';

interface SearchInputProps {
  value?: string;
  onChange: (value: string) => void;
  placeholder?: string;
  debounceMs?: number;
  className?: string;
  inputRef?: Ref<HTMLInputElement>;
  history?: readonly string[];
  onCommitQuery?: (query: string) => void;
  privateMode?: boolean;
}

export function SearchInput({
  value: controlledValue,
  onChange,
  placeholder = 'Search…',
  debounceMs = 300,
  className,
  inputRef,
  history = [],
  onCommitQuery,
  privateMode = false,
}: SearchInputProps) {
  const inputId = useId();
  const listboxId = useId();
  const [localValue, setLocalValue] = useState(controlledValue ?? '');
  const [focused, setFocused] = useState(false);
  const [dismissed, setDismissed] = useState(false);
  const [activeIndex, setActiveIndex] = useState(-1);

  const wrapperRef = useRef<HTMLDivElement>(null);
  const localInputRef = useRef<HTMLInputElement | null>(null);
  const debounceRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const commitTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const dirtyRef = useRef(false);

  const effectiveHistory = privateMode ? [] : history;
  const showHistory = focused && !dismissed && localValue.trim() === '' && effectiveHistory.length > 0;

  const assignInputRef = useCallback(
    (node: HTMLInputElement | null) => {
      localInputRef.current = node;
      if (typeof inputRef === 'function') {
        inputRef(node);
      } else if (inputRef && 'current' in inputRef) {
        inputRef.current = node;
      }
    },
    [inputRef],
  );

  const clearDebounce = useCallback(() => {
    if (debounceRef.current) {
      clearTimeout(debounceRef.current);
      debounceRef.current = undefined;
    }
  }, []);

  const clearCommitTimer = useCallback(() => {
    if (commitTimerRef.current) {
      clearTimeout(commitTimerRef.current);
      commitTimerRef.current = undefined;
    }
  }, []);

  const commitQuery = useCallback(
    (rawValue: string) => {
      clearCommitTimer();
      dirtyRef.current = false;
      if (privateMode) return;
      const trimmed = rawValue.trim();
      if (!trimmed) return;
      onCommitQuery?.(trimmed);
    },
    [clearCommitTimer, onCommitQuery, privateMode],
  );

  // Sync external value changes
  useEffect(() => {
    if (controlledValue !== undefined) {
      setLocalValue(controlledValue);
    }
  }, [controlledValue]);

  const handleChange = useCallback(
    (e: ChangeEvent<HTMLInputElement>) => {
      const newValue = e.target.value;
      setLocalValue(newValue);
      setActiveIndex(-1);
      setDismissed(false);
      dirtyRef.current = newValue.trim().length > 0;

      clearDebounce();
      clearCommitTimer();

      debounceRef.current = setTimeout(() => {
        debounceRef.current = undefined;
        onChange(newValue);
      }, debounceMs);

      if (!privateMode && onCommitQuery && newValue.trim()) {
        commitTimerRef.current = setTimeout(() => {
          commitTimerRef.current = undefined;
          commitQuery(newValue);
        }, Math.max(debounceMs + 600, 900));
      }
    },
    [clearCommitTimer, clearDebounce, commitQuery, debounceMs, onChange, onCommitQuery, privateMode],
  );

  const handleClear = useCallback(() => {
    clearDebounce();
    clearCommitTimer();
    dirtyRef.current = false;
    setLocalValue('');
    setActiveIndex(-1);
    setDismissed(false);
    onChange('');
    localInputRef.current?.focus();
  }, [clearCommitTimer, clearDebounce, onChange]);

  const selectHistoryEntry = useCallback(
    (query: string) => {
      clearDebounce();
      setLocalValue(query);
      setActiveIndex(-1);
      setDismissed(true);
      onChange(query);
      commitQuery(query);
    },
    [clearDebounce, commitQuery, onChange],
  );

  const handleKeyDown = useCallback(
    (e: KeyboardEvent<HTMLInputElement>) => {
      if (e.nativeEvent.isComposing) return;

      if (showHistory) {
        if (e.key === 'ArrowDown') {
          e.preventDefault();
          setActiveIndex((prev) => (prev + 1) % effectiveHistory.length);
          return;
        }
        if (e.key === 'ArrowUp') {
          e.preventDefault();
          setActiveIndex((prev) => (prev <= 0 ? effectiveHistory.length - 1 : prev - 1));
          return;
        }
        if (e.key === 'Escape') {
          e.preventDefault();
          e.stopPropagation();
          setDismissed(true);
          setActiveIndex(-1);
          return;
        }
        if (e.key === 'Enter' && activeIndex >= 0 && activeIndex < effectiveHistory.length) {
          e.preventDefault();
          selectHistoryEntry(effectiveHistory[activeIndex]);
          return;
        }
      }

      if (e.key === 'Enter') {
        const trimmed = localValue.trim();
        if (trimmed) {
          e.preventDefault();
          clearDebounce();
          onChange(localValue);
          commitQuery(localValue);
          setDismissed(true);
        }
      }
    },
    [
      activeIndex,
      clearDebounce,
      commitQuery,
      effectiveHistory,
      localValue,
      onChange,
      selectHistoryEntry,
      showHistory,
    ],
  );

  const handleBlur = useCallback(
    (e: FocusEvent<HTMLDivElement>) => {
      if (wrapperRef.current?.contains(e.relatedTarget as Node | null)) return;
      setFocused(false);
      setDismissed(false);
      setActiveIndex(-1);
      if (dirtyRef.current && localValue.trim()) {
        if (debounceRef.current) {
          clearDebounce();
          onChange(localValue);
        }
        commitQuery(localValue);
      }
    },
    [clearDebounce, commitQuery, localValue, onChange],
  );

  useEffect(() => {
    if (!showHistory) return;
    function handlePointerDown(event: PointerEvent) {
      if (!wrapperRef.current?.contains(event.target as Node)) {
        setDismissed(true);
        setActiveIndex(-1);
      }
    }
    document.addEventListener('pointerdown', handlePointerDown);
    return () => document.removeEventListener('pointerdown', handlePointerDown);
  }, [showHistory]);

  // Cleanup
  useEffect(() => {
    return () => {
      clearDebounce();
      clearCommitTimer();
    };
  }, [clearCommitTimer, clearDebounce]);

  return (
    <div ref={wrapperRef} className={`${styles.wrapper} ${className ?? ''}`} onBlur={handleBlur}>
      <Search className={styles.searchIcon} size={16} aria-hidden="true" />
      <label className="sr-only" htmlFor={inputId}>
        {placeholder}
      </label>
      <input
        id={inputId}
        ref={assignInputRef}
        type="text"
        autoComplete={privateMode ? "off" : undefined}
        autoCorrect={privateMode ? "off" : undefined}
        autoCapitalize={privateMode ? "off" : undefined}
        spellCheck={privateMode ? false : undefined}
        className={styles.input}
        value={localValue}
        onChange={handleChange}
        onFocus={() => {
          setFocused(true);
          setDismissed(false);
        }}
        onClick={() => {
          if (dismissed) setDismissed(false);
        }}
        onKeyDown={handleKeyDown}
        placeholder={placeholder}
        aria-label={placeholder}
        aria-autocomplete={privateMode ? undefined : 'list'}
        aria-expanded={showHistory || undefined}
        aria-controls={showHistory ? listboxId : undefined}
        aria-activedescendant={showHistory && activeIndex >= 0 ? `${listboxId}-${activeIndex}` : undefined}
      />
      {localValue && (
        <button
          className={styles.clearButton}
          onClick={handleClear}
          type="button"
          aria-label="Clear search"
        >
          <X size={14} />
        </button>
      )}
      {showHistory && (
        <ul id={listboxId} className={styles.historyDropdown} role="listbox" aria-label="Recent searches">
          {effectiveHistory.map((item, index) => {
            const isSelected = index === activeIndex;
            return (
              <li
                key={item}
                id={`${listboxId}-${index}`}
                role="option"
                aria-selected={isSelected}
                className={`${styles.historyOption} ${isSelected ? styles.historyOptionActive : ''}`}
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => selectHistoryEntry(item)}
              >
                <Clock className={styles.historyIcon} size={14} aria-hidden="true" />
                <span className={styles.historyLabel} dir="auto">{item}</span>
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}
