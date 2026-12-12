const {
  actionButton,
  detailCard,
  escapeHtml,
  paragraph,
  renderEmail,
} = require("./emailTemplate");

const resetPasswordHtmlTemplate = (resetURL) =>
  renderEmail({
    title: "Reset your password",
    eyebrow: "Account security",
    preheader: "Use this secure link to reset your Junior Pass password.",
    content: [
      paragraph("We received a request to reset the password for your Junior Pass account."),
      paragraph("If you made this request, use the button below. This link expires in 15 minutes."),
      actionButton(resetURL, "Reset password"),
      detailCard(`<p style="margin:0; color:#666473; font-family:Arial,sans-serif; font-size:13px; line-height:1.6;">If the button does not work, copy and paste this link into your browser:</p><p style="margin:10px 0 0; color:#3e7595; font-family:Arial,sans-serif; font-size:12px; line-height:1.6; overflow-wrap:anywhere; word-break:break-word;">${escapeHtml(resetURL)}</p>`),
      paragraph("If you did not request a password reset, you can safely ignore this email."),
    ].join(""),
  });

module.exports = { resetPasswordHtmlTemplate };
