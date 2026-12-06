import React from 'react';

export interface HiDesignMarkProps {
  size?: number;
  variant?: 'dark' | 'light';
  withRegistrationMarks?: boolean;
  className?: string;
}

export const HiDesignMark: React.FC<HiDesignMarkProps> = ({
  size = 18,
  variant = 'dark',
  withRegistrationMarks = size >= 28,
  className = '',
}) => {
  const isLight = variant === 'light';
  const bg = isLight ? '#faf9f6' : '#181715';
  const fg = isLight ? '#181715' : '#faf9f6';
  const bridgeOpacity = isLight ? 0.34 : 0.52;

  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 32 32"
      fill="none"
      aria-hidden="true"
      data-hidesign-mark="true"
      className={['shrink-0', className].filter(Boolean).join(' ')}
    >
      <rect width="32" height="32" rx="7.5" fill={bg} />
      <rect
        x="0.6"
        y="0.6"
        width="30.8"
        height="30.8"
        rx="6.9"
        stroke={fg}
        strokeOpacity="0.16"
        strokeWidth="1.2"
      />
      {withRegistrationMarks && (
        <path
          d="M4.75 7.25V4.75H7.25M24.75 4.75H27.25V7.25M4.75 24.75V27.25H7.25M24.75 27.25H27.25V24.75"
          stroke={fg}
          strokeOpacity={isLight ? '0.2' : '0.22'}
          strokeWidth="0.9"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      )}
      <rect x="9.75" y="14.5" width="5.5" height="3" fill={fg} fillOpacity={bridgeOpacity} />
      <rect x="6.75" y="8" width="3.5" height="16" rx="1" fill={fg} />
      <rect x="14.75" y="8" width="3.5" height="16" rx="1" fill={fg} />
      <rect x="21.75" y="14" width="3.5" height="10" rx="1" fill={fg} />
      <circle cx="23.5" cy="9.85" r="2.1" fill="#b84a27" />
    </svg>
  );
};
