'use client';

import React, { useState } from 'react';
import { ChevronDown } from 'lucide-react';
import { useI18n } from '../../lib/i18n';

export type StudioSelectSize = 'md' | 'sm' | 'xs' | 'bare';

export interface StudioSelectProps
  extends Omit<React.SelectHTMLAttributes<HTMLSelectElement>, 'size'> {
  size?: StudioSelectSize;
  wrapperClassName?: string;
  chevronClassName?: string;
}

const CHEVRON_SIZE: Record<StudioSelectSize, string> = {
  md: 'h-3.5 w-3.5',
  sm: 'h-3.5 w-3.5',
  xs: 'h-3 w-3',
  bare: 'h-3 w-3',
};

const GAP_SIZE: Record<StudioSelectSize, string> = {
  md: 'gap-2',
  sm: 'gap-1.5',
  xs: 'gap-1',
  bare: 'gap-1',
};

function extractNodeText(node: React.ReactNode): string {
  if (node == null || typeof node === 'boolean') return '';
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(extractNodeText).join('');
  if (React.isValidElement<{ children?: React.ReactNode }>(node)) {
    return extractNodeText(node.props.children);
  }
  return '';
}

function normalizeNativeSelectChildren(nodes: React.ReactNode): React.ReactNode {
  return React.Children.map(nodes, (child) => {
    if (!React.isValidElement<{ children?: React.ReactNode }>(child)) {
      return child;
    }
    if (child.type === 'option') {
      const ch = child.props.children;
      if (typeof ch === 'string' || typeof ch === 'number' || ch == null) {
        return child;
      }
      return React.cloneElement(child, undefined, extractNodeText(ch));
    }
    if (child.type === 'optgroup' || child.type === React.Fragment) {
      return React.cloneElement(
        child,
        undefined,
        normalizeNativeSelectChildren(child.props.children)
      );
    }
    return child;
  });
}

export function resolveSelectedOptionLabel(
  children: React.ReactNode,
  currentValue: string | number | readonly string[] | undefined
): string {
  const target =
    Array.isArray(currentValue)
      ? String(currentValue[0] ?? '')
      : currentValue !== undefined && currentValue !== null
        ? String(currentValue)
        : '';

  let firstLabel = '';
  let matchedLabel: string | null = null;

  const visit = (nodes: React.ReactNode) => {
    React.Children.forEach(nodes, (child) => {
      if (matchedLabel !== null || !React.isValidElement<{ value?: string | number; children?: React.ReactNode }>(child)) {
        return;
      }
      if (child.type === 'option') {
        const text = extractNodeText(child.props.children).trim();
        const optVal =
          child.props.value !== undefined && child.props.value !== null
            ? String(child.props.value)
            : text;
        if (!firstLabel && text) firstLabel = text;
        if (optVal === target) {
          matchedLabel = text;
        }
        return;
      }
      if (child.props && 'children' in child.props) {
        visit(child.props.children);
      }
    });
  };

  visit(children);
  return matchedLabel ?? firstLabel;
}

/**
 * Unified Studio `<select>` using a transparent native `<select className="opacity-0">` hit-target
 * over a flex visual shell with a single optically symmetric Lucide `ChevronDown`.
 * Preserves full native OS menus, keyboard navigation, and accessibility while making duplicate
 * or flush-right browser-native dropdown arrows impossible across Chrome, Safari, Firefox, and WebViews.
 */
export const StudioSelect = React.forwardRef<HTMLSelectElement, StudioSelectProps>(
  (
    {
      size = 'md',
      wrapperClassName = 'w-full',
      chevronClassName = '',
      className = '',
      value,
      defaultValue,
      onChange,
      disabled,
      children,
      ...rest
    },
    ref
  ) => {
    const { t, localizeNode } = useI18n();
    const [internalVal, setInternalVal] = useState(defaultValue);
    const effectiveValue = value !== undefined ? value : internalVal;
    const localizedChildren = localizeNode(children);
    const displayLabel = resolveSelectedOptionLabel(localizedChildren, effectiveValue);
    const localizedRest = { ...rest };
    if (typeof localizedRest['aria-label'] === 'string') {
      localizedRest['aria-label'] = t(localizedRest['aria-label']);
    }
    if (typeof localizedRest.title === 'string') {
      localizedRest.title = t(localizedRest.title);
    }

    return (
      <div
        className={`relative flex items-center justify-between ${GAP_SIZE[size]} ${wrapperClassName} ${className} ${
          disabled ? 'cursor-not-allowed opacity-50' : 'cursor-pointer'
        }`}
      >
        <span className="min-w-0 flex-1 truncate text-left">{displayLabel}</span>
        <ChevronDown
          aria-hidden="true"
          className={`shrink-0 text-[#68665f] ${CHEVRON_SIZE[size]} ${chevronClassName}`}
        />
        <select
          ref={ref}
          value={value}
          defaultValue={value === undefined ? defaultValue : undefined}
          disabled={disabled}
          onChange={(e) => {
            if (value === undefined) setInternalVal(e.target.value);
            onChange?.(e);
          }}
          {...localizedRest}
          className="absolute inset-0 h-full w-full cursor-pointer appearance-none opacity-0 disabled:cursor-not-allowed"
        >
          {normalizeNativeSelectChildren(localizedChildren)}
        </select>
      </div>
    );
  }
);

StudioSelect.displayName = 'StudioSelect';
