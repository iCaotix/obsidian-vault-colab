import type * as S from '../../http/schemas.ts';
import { api, type Body } from '../api.ts';
import { Field, FormGroup, useApp } from '../ui.tsx';

// The Password page: the password of the admin. If the account was made with a
// setup link, the current password is not necessary.

export function PasswordPage({ hasPassword }: { hasPassword: boolean }) {
  const { refresh, notify, showError, me } = useApp();
  const change = async (form: FormData, node: HTMLFormElement) => {
    if (form.get('new') !== form.get('repeat')) {
      notify('The two new passwords are different.', true);
      return;
    }
    const body: Body<typeof S.PatchMeBody> = {
      password: { current: String(form.get('current') ?? ''), new: String(form.get('new')) },
    };
    try {
      await api('PATCH', '/me', body);
      node.reset();
      notify('The password is changed. All other sessions of your account ended.');
      await refresh();
    } catch (err) {
      showError(err);
    }
  };
  return (
    <FormGroup
      title="Your password"
      submit="Change password"
      cta
      desc="A minimum of 10 characters. This ends all other sessions of your account."
      onSubmit={change}
    >
      {/* For password managers: the account for this form. */}
      <input type="text" name="username" autocomplete="username" value={me} hidden />
      {hasPassword ? (
        <Field name="current" label="Current password" type="password" autocomplete="current-password" required />
      ) : null}
      <Field name="new" label="New password" type="password" autocomplete="new-password" required minLength={10} />
      <Field
        name="repeat"
        label="New password again"
        type="password"
        autocomplete="new-password"
        required
        minLength={10}
      />
    </FormGroup>
  );
}
