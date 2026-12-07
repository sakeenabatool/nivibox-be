/**
 * Fake Brevo transport, installed by tests/helpers.js for every suite: tests
 * never send real email.
 *
 * - fake.sent: every payload handed to Brevo (sender, to, subject, htmlContent, textContent, tags).
 * - fake.failWith(error): every send throws `error` until reset().
 * - fake.to(email): the payloads addressed to one email.
 */
const fake = {
    sent: [],
    failure: null,

    reset() {
        this.sent = [];
        this.failure = null;
    },
    failWith(error) { this.failure = error; },
    to(email) { return this.sent.filter((p) => p.to.some((t) => t.email === email)); },

    async send(payload) {
        if (fake.failure) throw fake.failure;
        fake.sent.push(payload);
        return { messageId: `<fake-${fake.sent.length}@smtp-relay.brevo.test>` };
    }
};

module.exports = { fake };
