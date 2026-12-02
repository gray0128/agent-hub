import { Ellipsis, KeyRound, Moon, Plus, Sun } from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger
} from "@/components/ui/dropdown-menu";
import type { ThemeMode } from "@/stores/workbench-store";

export interface MobileMoreMenuProps {
  theme: ThemeMode;
  onOpenOnboarding: () => void;
  onOpenKeys: () => void;
  onToggleTheme: () => void;
}

export function MobileMoreMenu({
  theme,
  onOpenOnboarding,
  onOpenKeys,
  onToggleTheme
}: MobileMoreMenuProps) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button
          type="button"
          variant="ghost"
          size="icon"
          className="h-11 w-11 shrink-0 sm:hidden"
          aria-label="更多管理与外观选项"
          data-testid="mobile-more-menu-btn"
        >
          <Ellipsis className="h-4 w-4" strokeWidth={1.75} aria-hidden="true" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end">
        <DropdownMenuItem data-testid="mobile-menu-onboarding" onSelect={onOpenOnboarding}>
          <Plus className="h-4 w-4 text-muted-foreground" strokeWidth={1.75} aria-hidden="true" />
          <span>接入节点与 Token</span>
        </DropdownMenuItem>
        <DropdownMenuItem data-testid="mobile-menu-keys" onSelect={onOpenKeys}>
          <KeyRound className="h-4 w-4 text-muted-foreground" strokeWidth={1.75} aria-hidden="true" />
          <span>API Keys 凭证管理</span>
        </DropdownMenuItem>
        <DropdownMenuSeparator />
        <DropdownMenuItem data-testid="mobile-menu-theme" onSelect={onToggleTheme}>
          {theme === "dark" ? (
            <Sun className="h-4 w-4 text-muted-foreground" strokeWidth={1.75} aria-hidden="true" />
          ) : (
            <Moon className="h-4 w-4 text-muted-foreground" strokeWidth={1.75} aria-hidden="true" />
          )}
          <span>{theme === "dark" ? "切换浅色主题" : "切换深色主题"}</span>
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

export default MobileMoreMenu;
