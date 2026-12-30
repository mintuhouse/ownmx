import assert from "node:assert/strict"
import test from "node:test"

test("a failed save restores the form before announcing and focusing its own error", async (t) => {
  const button = { textContent: "Save changes" }
  const events = []
  const error = {
    set textContent(message) {
      assert.equal(form.inert, false)
      assert.equal(form["aria-busy"], undefined)
      assert.equal(button.disabled, false)
      assert.equal(button.textContent, "Save changes")
      events.push(message)
    },
    focus: () => events.push("focus"),
  }
  const form = {
    isConnected: true,
    addEventListener(name, handler) {
      this[name] = handler
    },
    setAttribute(name, value) {
      this[name] = value
    },
    removeAttribute(name) {
      delete this[name]
    },
    querySelector: (selector) => (selector === "#dialog-error" ? error : null),
  }
  const dialog = {
    addEventListener: t.mock.fn(),
    querySelector: () => form,
    showModal() {
      this.open = true
    },
  }
  globalThis.document = { querySelector: (selector) => (selector === "dialog" ? dialog : null) }
  globalThis.location = { host: "example.org" }
  t.after(() => {
    delete globalThis.document
    delete globalThis.location
  })
  const NativeFormData = FormData
  t.mock.method(globalThis, "FormData", function formValues() {
    return new NativeFormData()
  })
  const { modal } = await import("../public/ui.js")
  const pending = Promise.withResolvers()
  const save = t.mock.fn(() => pending.promise)
  save.mock.mockImplementationOnce(() => {
    throw new Error("Reserved alias")
  })
  modal("New alias", '<div role="alert">Existing warning</div>', save)
  assert.match(dialog.innerHTML, /id="dialog-error" role="alert" tabindex="-1"/)
  const submit = () => form.submit({ target: form, submitter: button, preventDefault: t.mock.fn() })
  await submit()
  assert.deepEqual(events, ["Reserved alias", "focus"])

  // A replacement dialog must never receive a stale error or lose focus.
  const saving = submit()
  form.isConnected = false
  pending.reject(new Error("Late failure"))
  await saving
  assert.deepEqual(events, ["Reserved alias", "focus"])
})
