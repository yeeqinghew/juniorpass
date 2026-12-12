const {
  detailCard,
  escapeHtml,
  paragraph,
  renderEmail,
} = require("./emailTemplate");

const otpHtmlTemplate = (otp) =>
  renderEmail({
    title: "Verify your email",
    eyebrow: "Account security",
    preheader: "Use this one-time code to verify your Junior Pass email address.",
    content: [
      paragraph("Hello,"),
      paragraph("Use the verification code below to finish setting up your Junior Pass account."),
      detailCard(`<p style="margin:0 0 8px; color:#6aa4c3; font-family:Arial,sans-serif; font-size:12px; font-weight:700; letter-spacing:1px; text-align:center; text-transform:uppercase;">Your verification code</p><p style="margin:0; color:#1a1a2e; font-family:Arial,sans-serif; font-size:32px; font-weight:700; letter-spacing:8px; text-align:center;">${escapeHtml(otp)}</p>`),
      paragraph("If you did not request this code, you can safely ignore this email."),
    ].join(""),
  });

module.exports = {
  otpHtmlTemplate,
};
