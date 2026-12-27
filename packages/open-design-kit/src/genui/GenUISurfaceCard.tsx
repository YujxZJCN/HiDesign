'use client';

import React, { useEffect, useState } from 'react';
import { Check, Loader2, Pencil, Plus, SlidersHorizontal, Trash2 } from 'lucide-react';
import { useKitLocale, type KitUiLocale } from '../i18n';

function translateOptionTag(rawTag: string | undefined, isEn: boolean): string | undefined {
  if (!rawTag || !isEn) return rawTag;
  const trimmed = rawTag.trim();
  if (trimmed === '核心' || trimmed === '必备' || trimmed === '必选' || trimmed === '基础') return 'Core';
  if (trimmed === '高优先' || trimmed === '高优') return 'High Priority';
  if (trimmed === '可选') return 'Optional';
  if (trimmed === '可后置' || trimmed === '延后') return 'Later';
  if (trimmed === '进阶' || trimmed === '增强' || trimmed === '扩展') return 'Advanced';
  if (trimmed === '加分') return 'Bonus';
  if (trimmed === '推荐') return 'Recommended';
  return rawTag;
}

function translateSurfaceTitle(rawTitle: string, isEn: boolean): string {
  if (!isEn || !rawTitle) return rawTitle;
  const trimmed = rawTitle.trim();
  if (
    trimmed === '产品功能' ||
    trimmed === '核心功能' ||
    trimmed === '功能模块' ||
    trimmed === '功能清单'
  ) {
    return 'Product Features';
  }
  if (trimmed === '功能决策') return 'Feature Decision';
  return rawTitle;
}

export interface GenUICardOption {
  id: string;
  label: string;
  description?: string;
  tag?: string;
}

export interface GenUISurfaceSpec {
  id: string;
  kind: 'choice' | 'multi-choice' | 'confirmation';
  title: string;
  description?: string;
  options: GenUICardOption[];
  defaultSelected?: string[];
  resolvedValue?: string[];
}

export interface GenUISurfaceCardProps {
  spec: GenUISurfaceSpec;
  busy?: boolean;
  readOnly?: boolean;
  /** 'canvas' renders as an instant-save structured section inside the Right Idea Spec Sheet; 'chat' renders compactly inside Chat for Sketch/Prototype clarifications. */
  variant?: 'chat' | 'canvas';
  hideHeader?: boolean;
  contextBadge?: string;
  onChangeSelection?: (surfaceId: string, selectedIds: string[]) => void;
  onRefineWithSelection?: (surfaceId: string, selectedIds: string[]) => void;
  onRespond?: (surfaceId: string, selectedIds: string[]) => void;
  onUpdateOption?: (
    surfaceId: string,
    optionId: string,
    patch: { label?: string; description?: string; tag?: string }
  ) => void;
  onAddOption?: (
    surfaceId: string,
    input: { label: string; description?: string; tag?: string }
  ) => void;
  onDeleteOption?: (surfaceId: string, optionId: string) => void;
  locale?: KitUiLocale;
}

interface OptionDraft {
  label: string;
  description: string;
  tag: string;
}

const EMPTY_DRAFT: OptionDraft = { label: '', description: '', tag: '' };

/**
 * Quiet studio decision & scope card adapted from OpenDesign GenUI.
 * In Idea stage ('canvas' variant), clicks save immediately into the Living Product Graph
 * without forcing an involuntary AI turn; explicit AI refinement stays opt-in.
 */
export const GenUISurfaceCard: React.FC<GenUISurfaceCardProps> = ({
  spec,
  busy = false,
  readOnly = false,
  variant = 'chat',
  hideHeader = false,
  contextBadge,
  onChangeSelection,
  onRefineWithSelection,
  onRespond,
  onUpdateOption,
  onAddOption,
  onDeleteOption,
  locale: localeProp,
}) => {
  const { isEn, tx } = useKitLocale(localeProp);
  const initialSelection =
    spec.resolvedValue && spec.resolvedValue.length > 0
      ? spec.resolvedValue
      : spec.defaultSelected && spec.defaultSelected.length > 0
        ? spec.defaultSelected
        : spec.options[0]
          ? [spec.options[0].id]
          : [];

  const [selected, setSelected] = useState<string[]>(initialSelection);
  const [editingOptionId, setEditingOptionId] = useState<string | null>(null);
  const [editDraft, setEditDraft] = useState<OptionDraft>(EMPTY_DRAFT);
  const [addingOption, setAddingOption] = useState(false);
  const [addDraft, setAddDraft] = useState<OptionDraft>(EMPTY_DRAFT);

  useEffect(() => {
    const next =
      spec.resolvedValue && spec.resolvedValue.length > 0
        ? spec.resolvedValue
        : spec.defaultSelected && spec.defaultSelected.length > 0
          ? spec.defaultSelected
          : spec.options[0]
            ? [spec.options[0].id]
            : [];
    setSelected(next);
  }, [spec.id, spec.resolvedValue, spec.defaultSelected, spec.options]);

  // Reset inline edit/add state when switching to a different surface or entering read-only mode
  useEffect(() => {
    setEditingOptionId(null);
    setAddingOption(false);
    setEditDraft(EMPTY_DRAFT);
    setAddDraft(EMPTY_DRAFT);
  }, [spec.id]);

  useEffect(() => {
    if (!readOnly) return;
    setEditingOptionId(null);
    setAddingOption(false);
    setEditDraft(EMPTY_DRAFT);
    setAddDraft(EMPTY_DRAFT);
  }, [readOnly]);

  // Clean Escape dismissal while an inline editor or add-block form is active
  useEffect(() => {
    if (!editingOptionId && !addingOption) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      if (document.querySelector('[data-hidesign-notifications-popover="true"]')) return;
      e.stopPropagation();
      if (editingOptionId) {
        setEditingOptionId(null);
      } else if (addingOption) {
        setAddingOption(false);
        setAddDraft(EMPTY_DRAFT);
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [editingOptionId, addingOption]);

  const isMulti = spec.kind === 'multi-choice';
  const isConfirmation = spec.kind === 'confirmation';
  const isConfirmed = Array.isArray(spec.resolvedValue) && spec.resolvedValue.length > 0;
  const hasInlineFormOpen = Boolean(editingOptionId) || addingOption;

  const toggle = (id: string) => {
    if (readOnly) return;
    let next: string[];
    if (!isMulti) {
      next = [id];
    } else {
      next = selected.includes(id)
        ? selected.length > 1
          ? selected.filter((item) => item !== id)
          : selected
        : [...selected, id];
    }
    setSelected(next);
    if (variant === 'canvas' && onChangeSelection) {
      onChangeSelection(spec.id, next);
    }
  };

  const openEditOption = (opt: GenUICardOption, e: React.MouseEvent) => {
    e.stopPropagation();
    if (readOnly || busy || !onUpdateOption) return;
    setAddingOption(false);
    setEditDraft({
      label: opt.label,
      description: opt.description || '',
      tag: opt.tag || '',
    });
    setEditingOptionId(opt.id);
  };

  const submitEditOption = (optionId: string) => {
    const label = editDraft.label.trim();
    if (readOnly || !label || !onUpdateOption) return;
    onUpdateOption(spec.id, optionId, {
      label,
      description: editDraft.description.trim(),
      tag: editDraft.tag.trim(),
    });
    setEditingOptionId(null);
  };

  const openAddOption = () => {
    if (readOnly || busy || !onAddOption) return;
    setEditingOptionId(null);
    setAddDraft(EMPTY_DRAFT);
    setAddingOption(true);
  };

  const submitAddOption = () => {
    const label = addDraft.label.trim();
    if (readOnly || !label || !onAddOption) return;
    onAddOption(spec.id, {
      label,
      description: addDraft.description.trim(),
      tag: addDraft.tag.trim(),
    });
    setAddingOption(false);
    setAddDraft(EMPTY_DRAFT);
  };

  const gridTopGap = hideHeader ? '' : 'mt-3 ';
  const gridClass =
    variant === 'canvas'
      ? `${
          spec.options.length === 3 && !isMulti && (!onAddOption || readOnly)
            ? `${gridTopGap}grid grid-cols-1 gap-2.5 md:grid-cols-3`
            : `${gridTopGap}grid grid-cols-1 gap-2 sm:grid-cols-2`
        } ${hasInlineFormOpen ? 'items-start' : ''}`
      : isConfirmation && spec.options.length === 2
        ? `${gridTopGap}grid grid-cols-1 gap-1.5 sm:grid-cols-2`
        : `${gridTopGap}space-y-1.5`;

  return (
    <div
      data-genui-kind={spec.kind}
      data-genui-readonly={readOnly ? 'true' : undefined}
      className={
        variant === 'canvas'
          ? 'py-0.5'
          : isConfirmation
            ? 'rounded-[8px] border border-[#181715]/15 bg-[#faf9f6] p-3.5'
            : 'rounded-[8px] border border-black/[0.09] bg-[#faf9f6] p-3.5'
      }
    >
      {!hideHeader && (
        <div className="flex flex-wrap items-start justify-between gap-2">
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-1.5">
              <h3 className="text-[13px] font-medium text-[#181715]">
                {translateSurfaceTitle(spec.title, isEn)}
              </h3>
              <span
                className={`whitespace-nowrap rounded px-1.5 py-0.5 text-[10px] ${
                  isConfirmation
                    ? 'bg-[#181715] font-medium text-white'
                    : 'bg-black/[0.05] text-[#68665f]'
                }`}
              >
                {isMulti
                  ? tx('多选', 'Multi-select')
                  : isConfirmation
                    ? tx('确认', 'Confirm')
                    : tx('单选', 'Single')}
              </span>
            </div>
            {spec.description && (
              <p className="mt-1 text-[11.5px] leading-relaxed text-[#68665f]">{spec.description}</p>
            )}
          </div>
          {contextBadge && (
            <span className="shrink-0 rounded-[5px] border border-black/[0.08] bg-[#faf9f6] px-2 py-0.5 text-[10.5px] text-[#57554e]">
              {contextBadge}
            </span>
          )}
        </div>
      )}

      <div className={gridClass}>
        {spec.options.map((opt) => {
          const isPicked = selected.includes(opt.id);
          const isEditing = !readOnly && editingOptionId === opt.id && Boolean(onUpdateOption);

          if (isEditing) {
            const canDelete = Boolean(onDeleteOption && spec.options.length > 1);
            return (
              <div
                key={opt.id}
                data-scope-option={opt.id}
                data-scope-editing="true"
                onClick={(e) => e.stopPropagation()}
                className="rounded-[7px] border border-[#181715] bg-white p-3 text-left shadow-[0_2px_10px_-4px_rgba(24,23,21,0.14)]"
              >
                <form
                  onSubmit={(e) => {
                    e.preventDefault();
                    submitEditOption(opt.id);
                  }}
                  onKeyDown={(e) => {
                    if (e.key === 'Escape') {
                      e.stopPropagation();
                      setEditingOptionId(null);
                    } else if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
                      e.preventDefault();
                      submitEditOption(opt.id);
                    }
                  }}
                  className="space-y-2"
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-[11px] font-medium text-[#68665f]">
                      {tx('编辑模块', 'Edit Module')}
                    </span>
                    {isPicked && (
                      <span className="whitespace-nowrap rounded-[4px] bg-[#f4f3ef] px-1.5 py-0.5 text-[10px] font-medium text-[#57554e]">
                        {tx('已勾选', 'Selected')}
                      </span>
                    )}
                  </div>

                  <label className="block space-y-1">
                    <span className="block text-[10.5px] font-medium text-[#68665f]">
                      {tx('模块名称', 'Module Name')}
                    </span>
                    <input
                      autoFocus
                      type="text"
                      maxLength={60}
                      value={editDraft.label}
                      onChange={(e) =>
                        setEditDraft((prev) => ({ ...prev, label: e.target.value }))
                      }
                      placeholder={tx('输入模块名称...', 'Enter module name...')}
                      className="w-full rounded-[6px] border border-black/[0.14] bg-[#fcfbf9] px-2.5 py-1.5 text-[12px] font-medium text-[#181715] outline-none transition focus:border-[#181715] focus:bg-white"
                    />
                  </label>

                  <label className="block space-y-1">
                    <span className="block text-[10.5px] font-medium text-[#68665f]">
                      {tx('模块说明', 'Description')}
                    </span>
                    <textarea
                      rows={2}
                      maxLength={200}
                      value={editDraft.description}
                      onChange={(e) =>
                        setEditDraft((prev) => ({ ...prev, description: e.target.value }))
                      }
                      placeholder={tx('简述功能内容与核心交互...', 'Briefly describe features and core interactions...')}
                      className="w-full resize-none rounded-[6px] border border-black/[0.14] bg-[#fcfbf9] px-2.5 py-1.5 text-[11.5px] leading-relaxed text-[#181715] outline-none transition focus:border-[#181715] focus:bg-white"
                    />
                  </label>

                  <label className="block space-y-1">
                    <span className="block text-[10.5px] font-medium text-[#68665f]">
                      {tx('标签（可选）', 'Tag (optional)')}
                    </span>
                    <input
                      type="text"
                      maxLength={24}
                      value={editDraft.tag}
                      onChange={(e) =>
                        setEditDraft((prev) => ({ ...prev, tag: e.target.value }))
                      }
                      placeholder={tx('如：核心、可选（留空不显示）', 'e.g. Core, Optional (leave blank to hide)')}
                      className="w-full rounded-[6px] border border-black/[0.14] bg-[#fcfbf9] px-2.5 py-1 text-[11px] text-[#181715] outline-none transition focus:border-[#181715] focus:bg-white"
                    />
                  </label>

                  <div className="flex items-center justify-between gap-2 border-t border-black/[0.06] pt-2">
                    {canDelete ? (
                      <button
                        type="button"
                        data-scope-delete={opt.id}
                        onClick={() => {
                          onDeleteOption?.(spec.id, opt.id);
                          setEditingOptionId(null);
                        }}
                        className="inline-flex items-center gap-1 whitespace-nowrap rounded-[5px] px-1.5 py-1 text-[11px] text-[#8a8880] transition hover:bg-red-50 hover:text-red-600"
                      >
                        <Trash2 className="h-3 w-3" />
                        {tx('删除', 'Delete')}
                      </button>
                    ) : (
                      <span className="text-[10px] text-[#9b9991]">{tx('Esc 取消', 'Esc to cancel')}</span>
                    )}
                    <div className="flex items-center gap-1.5">
                      <button
                        type="button"
                        onClick={() => setEditingOptionId(null)}
                        className="whitespace-nowrap rounded-[5px] px-2 py-1 text-[11.5px] text-[#68665f] transition hover:bg-black/[0.05] hover:text-[#181715]"
                      >
                        {tx('取消', 'Cancel')}
                      </button>
                      <button
                        type="submit"
                        disabled={!editDraft.label.trim()}
                        className="whitespace-nowrap rounded-[5px] bg-[#181715] px-2.5 py-1 text-[11.5px] font-medium text-white transition hover:bg-[#2e2c29] disabled:opacity-40"
                      >
                        {tx('保存', 'Save')}
                      </button>
                    </div>
                  </div>
                </form>
              </div>
            );
          }

          return (
            <div
              key={opt.id}
              role="button"
              tabIndex={readOnly ? -1 : 0}
              aria-pressed={isPicked}
              aria-disabled={readOnly ? 'true' : undefined}
              data-scope-option={opt.id}
              onClick={readOnly ? undefined : () => toggle(opt.id)}
              onKeyDown={
                readOnly
                  ? undefined
                  : (e) => {
                      if (e.target !== e.currentTarget) return;
                      if (e.key === 'Enter' || e.key === ' ') {
                        e.preventDefault();
                        toggle(opt.id);
                      }
                    }
              }
              className={`group flex w-full items-start justify-between gap-2.5 rounded-[7px] border px-3 py-2.5 text-left transition outline-none ${
                readOnly
                  ? isPicked
                    ? 'cursor-default border-[#181715]/60 bg-[#faf9f6] text-[#181715]'
                    : 'cursor-default border-black/[0.07] bg-white/80 text-[#3d3c37]'
                  : isPicked
                    ? 'cursor-pointer border-[#181715] bg-[#faf9f6] text-[#181715] focus-visible:ring-2 focus-visible:ring-[#181715]/25'
                    : 'cursor-pointer border-black/[0.08] bg-white text-[#3d3c37] hover:border-black/[0.22] focus-visible:ring-2 focus-visible:ring-[#181715]/25'
              }`}
            >
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-center gap-1.5 text-[12px] font-medium">
                  <span>{opt.label}</span>
                  {opt.tag && (
                    <span className="whitespace-nowrap rounded bg-black/[0.05] px-1.5 py-0.5 text-[10px] font-normal text-[#57554e]">
                      {translateOptionTag(opt.tag, isEn)}
                    </span>
                  )}
                </div>
                {opt.description && (
                  <div className="mt-1 text-[11px] leading-relaxed text-[#68665f]">
                    {opt.description}
                  </div>
                )}
              </div>
              <div className="flex shrink-0 flex-col items-end justify-between gap-1.5 self-stretch">
                <span
                  className={`mt-0.5 grid h-4 w-4 shrink-0 place-items-center border transition ${
                    isMulti ? 'rounded-[4px]' : 'rounded-full'
                  } ${
                    isPicked
                      ? 'border-[#181715] bg-[#181715] text-white'
                      : 'border-black/[0.22] bg-white'
                  }`}
                >
                  {isPicked && <Check className="h-2.5 w-2.5 stroke-[2.6]" />}
                </span>
                {!readOnly && variant === 'canvas' && onUpdateOption && (
                  <button
                    type="button"
                    data-scope-edit={opt.id}
                    disabled={busy}
                    onClick={(e) => openEditOption(opt, e)}
                    aria-label={isEn ? `Edit module "${opt.label}"` : `编辑模块「${opt.label}」`}
                    title={tx('手动编辑此模块', 'Edit module')}
                    className="-mb-0.5 -mr-0.5 grid h-5 w-5 place-items-center rounded-[4px] text-[#9b9991] transition hover:bg-black/[0.06] hover:text-[#181715] group-hover:text-[#57554e] disabled:pointer-events-none disabled:opacity-35"
                  >
                    <Pencil className="h-3 w-3" />
                  </button>
                )}
              </div>
            </div>
          );
        })}

        {!readOnly && variant === 'canvas' && onAddOption && (
          addingOption ? (
            <div
              data-scope-add-form="true"
              onClick={(e) => e.stopPropagation()}
              className="rounded-[7px] border border-[#181715] bg-white p-3 text-left shadow-[0_2px_10px_-4px_rgba(24,23,21,0.14)]"
            >
              <form
                onSubmit={(e) => {
                  e.preventDefault();
                  submitAddOption();
                }}
                onKeyDown={(e) => {
                  if (e.key === 'Escape') {
                    e.stopPropagation();
                    setAddingOption(false);
                    setAddDraft(EMPTY_DRAFT);
                  } else if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
                    e.preventDefault();
                    submitAddOption();
                  }
                }}
                className="space-y-2"
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="text-[11px] font-medium text-[#68665f]">
                    {tx('新增模块', 'Add Module')}
                  </span>
                  {isMulti && (
                    <span className="whitespace-nowrap rounded-[4px] bg-[#f4f3ef] px-1.5 py-0.5 text-[10px] text-[#57554e]">
                      {tx('添加后默认勾选', 'Selected by default')}
                    </span>
                  )}
                </div>

                <label className="block space-y-1">
                  <span className="block text-[10.5px] font-medium text-[#68665f]">
                    {tx('模块名称', 'Module Name')}
                  </span>
                  <input
                    autoFocus
                    type="text"
                    maxLength={60}
                    value={addDraft.label}
                    onChange={(e) =>
                      setAddDraft((prev) => ({ ...prev, label: e.target.value }))
                    }
                    placeholder={tx('输入要新增的功能模块名称...', 'Enter new feature module name...')}
                    className="w-full rounded-[6px] border border-black/[0.14] bg-[#fcfbf9] px-2.5 py-1.5 text-[12px] font-medium text-[#181715] outline-none transition focus:border-[#181715] focus:bg-white"
                  />
                </label>

                <label className="block space-y-1">
                  <span className="block text-[10.5px] font-medium text-[#68665f]">
                    {tx('模块说明', 'Description')}
                  </span>
                  <textarea
                    rows={2}
                    maxLength={200}
                    value={addDraft.description}
                    onChange={(e) =>
                      setAddDraft((prev) => ({ ...prev, description: e.target.value }))
                    }
                    placeholder={tx('一句话描述该功能要解决的场景（可选）...', 'Briefly describe what this module solves (optional)...')}
                    className="w-full resize-none rounded-[6px] border border-black/[0.14] bg-[#fcfbf9] px-2.5 py-1.5 text-[11.5px] leading-relaxed text-[#181715] outline-none transition focus:border-[#181715] focus:bg-white"
                  />
                </label>

                <label className="block space-y-1">
                  <span className="block text-[10.5px] font-medium text-[#68665f]">
                    {tx('标签（可选）', 'Tag (optional)')}
                  </span>
                  <input
                    type="text"
                    maxLength={24}
                    value={addDraft.tag}
                    onChange={(e) =>
                      setAddDraft((prev) => ({ ...prev, tag: e.target.value }))
                    }
                    placeholder={tx('如：核心、可选（留空不显示）', 'e.g. Core, Optional (leave blank to hide)')}
                    className="w-full rounded-[6px] border border-black/[0.14] bg-[#fcfbf9] px-2.5 py-1 text-[11px] text-[#181715] outline-none transition focus:border-[#181715] focus:bg-white"
                  />
                </label>

                <div className="flex items-center justify-between gap-2 border-t border-black/[0.06] pt-2">
                  <span className="text-[10px] text-[#9b9991]">{tx('Esc 取消', 'Esc to cancel')}</span>
                  <div className="flex items-center gap-1.5">
                    <button
                      type="button"
                      onClick={() => {
                        setAddingOption(false);
                        setAddDraft(EMPTY_DRAFT);
                      }}
                      className="whitespace-nowrap rounded-[5px] px-2 py-1 text-[11.5px] text-[#68665f] transition hover:bg-black/[0.05] hover:text-[#181715]"
                    >
                      {tx('取消', 'Cancel')}
                    </button>
                    <button
                      type="submit"
                      disabled={!addDraft.label.trim()}
                      className="whitespace-nowrap rounded-[5px] bg-[#181715] px-2.5 py-1 text-[11.5px] font-medium text-white transition hover:bg-[#2e2c29] disabled:opacity-40"
                    >
                      {tx('添加', 'Add')}
                    </button>
                  </div>
                </div>
              </form>
            </div>
          ) : (
            <button
              type="button"
              data-scope-add-trigger="true"
              disabled={busy}
              onClick={openAddOption}
              className="flex min-h-[64px] w-full items-center justify-center gap-1.5 rounded-[7px] border border-dashed border-black/[0.14] bg-transparent px-3 py-2.5 text-[12px] text-[#68665f] transition hover:border-black/[0.3] hover:bg-white/80 hover:text-[#181715] disabled:pointer-events-none disabled:opacity-40"
            >
              <Plus className="h-3.5 w-3.5" />
              <span>{tx('新增模块', 'Add Module')}</span>
            </button>
          )
        )}
      </div>

      {variant === 'canvas' ? (
        <div className="mt-3 flex flex-wrap items-center justify-between gap-2 border-t border-black/[0.06] pt-2.5">
          <span className="inline-flex items-center gap-1.5 text-[11px] text-[#68665f]">
            <span className="h-1.5 w-1.5 rounded-full bg-[#15803d]" />
            {isEn ? `${selected.length} selected` : `已选 ${selected.length} 项`}
          </span>
          {!readOnly && onRefineWithSelection && (
            <button
              type="button"
              onClick={() => onRefineWithSelection(spec.id, selected)}
              disabled={selected.length === 0 || busy}
              className="inline-flex items-center gap-1 whitespace-nowrap rounded-[6px] border border-black/[0.12] bg-white px-2.5 py-1 text-[11px] font-medium text-[#181715] transition hover:border-black/[0.28] disabled:opacity-40"
            >
              {busy ? (
                <Loader2 className="h-3 w-3 animate-spin" />
              ) : (
                <SlidersHorizontal className="h-3 w-3 text-[#57554e]" />
              )}
              <span>{busy ? tx('细化中...', 'Refining...') : tx('按已选功能细化简报', 'Refine Brief with Selected')}</span>
            </button>
          )}
        </div>
      ) : (
        <div className="mt-3 flex flex-wrap items-center justify-between gap-2">
          <span className="text-[11px] text-[#8a8880]">
            {readOnly
              ? tx('只读角色不可提交选择', 'Read-only role cannot submit choices')
              : isConfirmed
                ? isConfirmation
                  ? tx('已确认，可调整重提', 'Confirmed · you can adjust and resubmit')
                  : tx('已记录，可调整重提', 'Recorded · you can adjust and resubmit')
                : isConfirmation
                  ? tx('请确认后继续', 'Please confirm to continue')
                  : tx('仅作用于当前阶段', 'Applies to current stage only')}
          </span>
          {!readOnly && onRespond && (
            <button
              type="button"
              onClick={() =>
                onRespond(
                  spec.id,
                  selected.length > 0 ? selected : isConfirmation ? ['confirmed'] : selected
                )
              }
              disabled={(!isConfirmation && selected.length === 0) || (isConfirmation && spec.options.length > 0 && selected.length === 0) || busy}
              className="inline-flex items-center gap-1.5 whitespace-nowrap rounded-[6px] bg-[#181715] px-3 py-1.5 text-[11.5px] font-medium text-white transition hover:bg-[#2e2c29] disabled:opacity-40"
            >
              {busy && <Loader2 className="h-3 w-3 animate-spin" />}
              <span>
                {busy
                  ? tx('更新中...', 'Updating...')
                  : isConfirmation
                    ? isConfirmed
                      ? tx('更新确认', 'Update Confirmation')
                      : tx('确认并继续', 'Confirm & Continue')
                    : isConfirmed
                      ? tx(`更新已选 (${selected.length})`, `Update Selected (${selected.length})`)
                      : tx(`确认已选 ${selected.length} 项`, `Confirm ${selected.length} Selected`)}
              </span>
            </button>
          )}
        </div>
      )}
    </div>
  );
};
