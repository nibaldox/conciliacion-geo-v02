import { ReactNode, ButtonHTMLAttributes } from 'react';
import { Spinner } from './Spinner';

type Variant = 'primary' | 'secondary' | 'ghost' | 'danger' | 'launch' | 'terminal';
type Size = 'sm' | 'md' | 'lg';

export interface ButtonProps extends Omit<ButtonHTMLAttributes<HTMLButtonElement>, 'children'> {
  variant?: Variant;
  size?: Size;
  loading?: boolean;
  fullWidth?: boolean;
  leftIcon?: ReactNode;
  rightIcon?: ReactNode;
  children?: ReactNode;
}

interface VariantStyle {
  base: React.CSSProperties;
  hover?: React.CSSProperties;
  focus: string;
  textClass?: string;
  hoverClass?: string;
}

const VARIANT_STYLES: Record<Variant, VariantStyle> = {
  // Fondo con contraste AA (blanco sobre azul) en tema oscuro. El realce al
  // pasar el cursor es una sombra interior que oscurece solo el fondo; el texto
  // no cambia, así que el contraste no baja.
  primary: {
    base: { backgroundColor: 'var(--color-action-primary)', color: 'var(--color-accent-fg)' },
    focus: 'focus-visible:ring-mine-blue',
    hoverClass: 'hover:shadow-[inset_0_0_0_999px_rgba(0,0,0,0.12)]',
  },
  secondary: {
    base: {
      backgroundColor: 'var(--color-surface-raised)',
      color: 'var(--color-text-primary)',
      border: '1px solid var(--color-border)',
    },
    hover: { borderColor: 'var(--color-border-strong)' },
    focus: 'focus-visible:ring-mine-blue',
  },
  ghost: {
    base: { backgroundColor: 'transparent', color: 'var(--color-text-secondary)' },
    focus: 'focus-visible:ring-mine-blue',
  },
  danger: {
    base: { backgroundColor: 'var(--color-mine-red)', color: 'var(--color-accent-fg)' },
    hover: { filter: 'brightness(1.1)' },
    focus: 'focus-visible:ring-mine-red',
  },
  // The Mission Control hero CTA. Resting style is the base accent (AA contrast);
  // hover only lifts the button through hoverClass (no filter, so the text never dims).
  launch: {
    base: {
      backgroundColor: 'var(--color-accent)',
      color: 'var(--color-accent-fg)',
      boxShadow: '0 0 0 1px var(--color-accent-bright) inset, var(--shadow-glow-accent)',
    },
    hoverClass: 'hover:-translate-y-px',
    focus: 'focus-visible:ring-accent',
    textClass: 'font-semibold',
  },
  // Terminal / "console" button — monospace, subtle border, like
  // a command in a terminal. Used for secondary actions that
  // feel like "I issued a command".
  terminal: {
    base: {
      backgroundColor: 'var(--color-surface-sunken)',
      color: 'var(--color-accent-bright)',
      border: '1px solid var(--color-border)',
      fontFamily: 'var(--font-sans)',
    },
    hover: {
      borderColor: 'var(--color-accent)',
      color: 'var(--color-accent-bright)',
    },
    focus: 'focus-visible:ring-accent',
  },
};

const SIZE_STYLES: Record<Size, string> = {
  sm: 'px-3 py-1.5 text-xs gap-1.5',
  md: 'px-4 py-2 text-sm gap-2',
  lg: 'px-6 py-2.5 text-sm gap-2.5',
};

const SIZE_FOR_LAUNCH: Record<Size, string> = {
  sm: 'px-4 py-2 text-xs gap-2',
  md: 'px-5 py-2.5 text-sm gap-2.5',
  lg: 'px-8 py-4 text-base gap-3',
};

export function Button({
  variant = 'primary',
  size = 'md',
  loading = false,
  disabled = false,
  fullWidth = false,
  leftIcon,
  rightIcon,
  children,
  className = '',
  style,
  onClick,
  type = 'button',
  ...rest
}: ButtonProps) {
  const isDisabled = disabled || loading;
  const v = VARIANT_STYLES[variant];
  const sizeCls = (variant === 'launch' ? SIZE_FOR_LAUNCH : SIZE_STYLES)[size];

  return (
    <button
      type={type}
      disabled={isDisabled}
      onClick={isDisabled ? undefined : onClick}
      className={[
        'inline-flex items-center justify-center rounded-md font-medium',
        'transition-all duration-150',
        'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-offset-1',
        'disabled:opacity-50 disabled:cursor-not-allowed',
        v.focus,
        v.textClass ?? '',
        v.hoverClass ?? '',
        sizeCls,
        fullWidth ? 'w-full' : '',
        className,
      ].filter(Boolean).join(' ')}
      style={{ ...v.base, ...(v.hover ?? {}), ...style }}
      aria-busy={loading || undefined}
      data-variant={variant}
      {...rest}
    >
      {loading ? (
        <Spinner size={size === 'lg' ? 'md' : 'sm'} />
      ) : (
        leftIcon && <span className="inline-flex shrink-0">{leftIcon}</span>
      )}
      {children && <span className={loading ? 'opacity-70' : ''}>{children}</span>}
      {!loading && rightIcon && <span className="inline-flex shrink-0">{rightIcon}</span>}
    </button>
  );
}
