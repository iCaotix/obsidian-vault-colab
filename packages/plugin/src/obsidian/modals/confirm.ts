import { type App, ConfirmationModal } from 'obsidian';
import { t } from '../../i18n/index.ts';

/**
 * Ask before an action: true once the user clicks it, false for Not now or a
 * dialog closed without it. A destructive action, one that deletes or is hard
 * to undo, has its button styled so, and Not now has the focus, so Enter never
 * takes it.
 */
export function confirm(
  app: App,
  text: string,
  action: string,
  opts: { destructive?: boolean } = {},
): Promise<boolean> {
  return new Promise((resolve) => {
    let confirmed = false;
    new ConfirmationModal(app)
      .setContent(text)
      .addButton((b) => {
        b.setButtonText(action).setCta();
        if (opts.destructive) b.setDestructive();
        b.onClick(() => {
          confirmed = true;
        });
      })
      .addButton((b) => {
        b.setButtonText(t('button.notNow'))
          .setCancel()
          .onClick(() => {});
        if (opts.destructive) b.setInitialFocus();
      })
      .setCloseCallback(() => resolve(confirmed))
      .open();
  });
}
