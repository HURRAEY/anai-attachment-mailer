import * as Tooltip from '@radix-ui/react-tooltip';
import type { ButtonHTMLAttributes, ReactNode } from 'react';

interface Props extends Omit<ButtonHTMLAttributes<HTMLButtonElement>, 'title'> {
    label: string;
    children: ReactNode;
}

export function IconButton({ label, className = 'icon-button', children, ...props }: Props) {
    return (
        <Tooltip.Root>
            <Tooltip.Trigger asChild>
                <button type="button" className={className} aria-label={label} {...props}>{children}</button>
            </Tooltip.Trigger>
            <Tooltip.Portal>
                <Tooltip.Content className="tooltip" sideOffset={6}>
                    {label}
                    <Tooltip.Arrow className="tooltip-arrow" />
                </Tooltip.Content>
            </Tooltip.Portal>
        </Tooltip.Root>
    );
}
