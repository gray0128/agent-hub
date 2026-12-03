import * as React from "react";
import * as DialogPrimitive from "@radix-ui/react-dialog";
import { X } from "lucide-react";
import { cn } from "@/lib/utils";

export const Sheet = DialogPrimitive.Root;
export const SheetTrigger = DialogPrimitive.Trigger;
export const SheetClose = DialogPrimitive.Close;

export interface SheetContentProps
  extends React.ComponentPropsWithoutRef<typeof DialogPrimitive.Content> {
  side?: "left" | "right";
  title?: string;
  overlayClassName?: string;
}

export const SheetContent = React.forwardRef<
  React.ComponentRef<typeof DialogPrimitive.Content>,
  SheetContentProps
>(({ side = "left", title = "面板", overlayClassName, className, children, ...props }, ref) => (
  <DialogPrimitive.Portal>
    <DialogPrimitive.Overlay
      className={cn("fixed inset-0 z-50 bg-black/60 backdrop-blur-[2px]", overlayClassName)}
    />
    <DialogPrimitive.Content
      ref={ref}
      aria-describedby={undefined}
      className={cn(
        "fixed inset-y-0 z-50 flex w-[min(88vw,360px)] flex-col border-border bg-background pt-[var(--safe-top)] pb-[var(--safe-bottom)] shadow-2xl focus:outline-none",
        side === "left"
          ? "left-0 border-r pl-[var(--safe-left)]"
          : "right-0 border-l pr-[var(--safe-right)]",
        className
      )}
      {...props}
    >
      <div className="flex min-h-12 shrink-0 items-center justify-between gap-2 border-b border-border bg-surface-elevated pl-3 pr-1">
        <DialogPrimitive.Title className="truncate text-xs font-semibold tracking-tight text-foreground">
          {title}
        </DialogPrimitive.Title>
        <DialogPrimitive.Close
          aria-label="关闭抽屉"
          className="inline-flex h-11 w-11 shrink-0 items-center justify-center rounded-[6px] text-muted-foreground transition-[color,background-color] duration-150 hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring cursor-pointer"
        >
          <X className="h-4 w-4" strokeWidth={1.75} aria-hidden="true" />
        </DialogPrimitive.Close>
      </div>
      <div className="min-h-0 flex-1 overflow-hidden">{children}</div>
    </DialogPrimitive.Content>
  </DialogPrimitive.Portal>
));
SheetContent.displayName = "SheetContent";
