// A key that goes to an input method, such as the Enter that confirms the
// text being converted. Safari sends that Enter after the composition ended,
// when only the key code still tells it apart from an ordinary one.
export const isInputMethodKey = (
  event: Pick<KeyboardEvent, 'isComposing' | 'keyCode'>
) => event.isComposing || event.keyCode === 229;
