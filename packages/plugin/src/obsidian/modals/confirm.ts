import { type App, ConfirmationModal } from 'obsidian';
import { t } from '../../i18n/index.ts';

/**
 * Asks before an action. The result is true after the user clicks the button of
 * the action. It is false for Not now, or if the user closes the dialog. An
 * action that deletes data, or that is difficult to undo, has a button with the
 * warning style. Then Not now has the focus. Thus Enter does not start the
 * action.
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
