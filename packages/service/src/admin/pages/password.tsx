import type * as S from '../../http/schemas.ts';
import { api, type Body } from '../api.ts';
import { Field, FormGroup, useApp } from '../ui.tsx';

// The Password page: the admin's own password, without the current one for
// an account made with a setup link.

export function PasswordPage({ hasPassword }: { hasPassword: boolean }) {
  const { refresh, notify, showError, me } = useApp();
  const change = async (form: FormData, node: HTMLFormElement) => {
    if (form.get('new') !== form.get('repeat')) {
      notify('The two new passwords differ.', true);
      return;
    }
    const body: Body<typeof S.PatchMeBody> = {
      password: { current: String(form.get('current') ?? ''), new: String(form.get('new')) },
    };
    try {
      await api('PATCH', '/me', body);
      node.reset();
      notify('Password changed. Every other session of your account ended.');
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
      desc="At least 10 characters. Every other session of your account ends."
      onSubmit={change}
    >
      {/* For password managers: whose password the form changes. */}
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
