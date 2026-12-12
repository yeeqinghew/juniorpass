const escapeHtml = (value) =>
  String(value ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#039;");

const renderEmail = ({
  title,
  eyebrow = "Junior Pass",
  preheader = "",
  content,
  footer = "This is an automated message from Junior Pass.",
  logoUrl = "https://www.juniorpass.sg/juniorpass-logo.png",
}) => `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <meta name="color-scheme" content="light" />
    <meta name="supported-color-schemes" content="light" />
    <title>${escapeHtml(title)}</title>
    <style>
      @media only screen and (max-width: 620px) {
        .jp-email-shell { width: 100% !important; }
        .jp-email-gutter { padding: 24px 16px !important; }
        .jp-email-content { padding: 30px 24px !important; }
        .jp-email-title { font-size: 27px !important; }
        .jp-email-button { display: block !important; text-align: center !important; }
      }
    </style>
  </head>
  <body style="margin:0; padding:0; background:#fcfbf8; color:#24263b;">
    <div style="display:none; max-height:0; overflow:hidden; opacity:0; color:transparent;">${escapeHtml(preheader)}</div>
    <table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" style="width:100%; background:#fcfbf8; border-collapse:collapse;">
      <tr><td class="jp-email-gutter" align="center" style="padding:40px 24px;">
        <table role="presentation" class="jp-email-shell" width="600" cellspacing="0" cellpadding="0" border="0" style="width:600px; max-width:600px; border-collapse:collapse;">
          <tr><td align="center" style="padding:0 0 20px;">
            <img src="${escapeHtml(logoUrl)}" width="112" alt="Junior Pass" style="display:block; width:112px; max-width:112px; height:auto; border:0;" />
          </td></tr>
          <tr><td style="overflow:hidden; background:#ffffff; border:1px solid #e7edf0; border-radius:20px; box-shadow:0 8px 24px rgba(26,26,46,0.08);">
            <table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" style="width:100%; border-collapse:collapse;">
              <tr><td width="50%" style="height:7px; background:#98bdd2; font-size:0; line-height:0;">&nbsp;</td><td width="50%" style="height:7px; background:#f3a5c7; font-size:0; line-height:0;">&nbsp;</td></tr>
              <tr><td class="jp-email-content" colspan="2" style="padding:40px 48px 44px;">
                <p style="margin:0 0 10px; color:#6aa4c3; font-family:Arial,sans-serif; font-size:12px; font-weight:700; letter-spacing:1.2px; text-transform:uppercase;">${escapeHtml(eyebrow)}</p>
                <h1 class="jp-email-title" style="margin:0 0 18px; color:#1a1a2e; font-family:Arial,sans-serif; font-size:30px; line-height:1.25;">${escapeHtml(title)}</h1>
                ${content}
              </td></tr>
            </table>
          </td></tr>
          <tr><td align="center" style="padding:22px 24px 0; color:#888691; font-family:Arial,sans-serif; font-size:12px; line-height:1.6;">
            ${footer}<br />© ${new Date().getFullYear()} Junior Pass · Singapore
          </td></tr>
        </table>
      </td></tr>
    </table>
  </body>
</html>`;

const paragraph = (content) =>
  `<p style="margin:0 0 18px; color:#555568; font-family:Arial,sans-serif; font-size:16px; line-height:1.65;">${content}</p>`;

const actionButton = (href, label) =>
  `<table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" style="width:100%; margin:26px 0 0; border-collapse:collapse;"><tr><td align="center" style="background:#8dbbd3; border-radius:10px; box-shadow:0 4px 12px rgba(141,187,211,0.32);"><a class="jp-email-button" href="${escapeHtml(href)}" style="display:block; padding:15px 24px; color:#ffffff; font-family:Arial,sans-serif; font-size:15px; font-weight:700; line-height:1; text-align:center; text-decoration:none;">${escapeHtml(label)}</a></td></tr></table>`;

const detailCard = (content, tone = "blue") => {
  const styles = tone === "pink"
    ? "background:#fff8fb; border:1px solid #f6dce7;"
    : "background:#f8fcff; border:1px solid #dcecf4;";
  return `<table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" style="width:100%; margin:24px 0 0; border-collapse:separate; ${styles} border-radius:14px;"><tr><td style="padding:20px 22px;">${content}</td></tr></table>`;
};

const partnerInvitationEmail = ({ email, partnerName, temporaryPassword }) =>
  renderEmail({
    title: "Welcome to the Partner Portal",
    eyebrow: "Partner invitation",
    preheader: "Your Junior Pass Partner Portal access is ready.",
    content: [
      paragraph(`Hello${partnerName ? ` <strong style="color:#1a1a2e;">${escapeHtml(partnerName)}</strong>` : ""},`),
      paragraph("You have been invited to join Junior Pass as an activity partner. Use the temporary credentials below to sign in and complete your business profile."),
      detailCard(`<p style="margin:0 0 14px; color:#1a1a2e; font-family:Arial,sans-serif; font-size:16px; font-weight:700;">Your temporary access</p><p style="margin:0 0 10px; color:#6d6d7e; font-family:Arial,sans-serif; font-size:12px; font-weight:700; letter-spacing:.8px; text-transform:uppercase;">Email</p><p style="margin:0 0 16px; color:#24263b; font-family:Arial,sans-serif; font-size:15px; font-weight:600; overflow-wrap:anywhere;">${escapeHtml(email)}</p><p style="margin:0 0 10px; color:#6d6d7e; font-family:Arial,sans-serif; font-size:12px; font-weight:700; letter-spacing:.8px; text-transform:uppercase;">Temporary password</p><p style="margin:0; color:#24263b; font-family:monospace; font-size:16px; font-weight:700; letter-spacing:.5px;">${escapeHtml(temporaryPassword)}</p>`),
      actionButton("https://partner.juniorpass.sg/login", "Sign in to Partner Portal"),
      detailCard(`<p style="margin:0 0 8px; color:#1a1a2e; font-family:Arial,sans-serif; font-size:15px; font-weight:700;">What happens next</p><ol style="margin:0; padding-left:20px; color:#555568; font-family:Arial,sans-serif; font-size:14px; line-height:1.75;"><li>Sign in with the temporary password.</li><li>Create a new password when prompted.</li><li>Complete your business profile and add an outlet.</li><li>Create your first class listing.</li></ol>`, "pink"),
      paragraph('Need help? Contact <a href="mailto:support@juniorpass.sg" style="color:#5793b5; text-decoration:none;">support@juniorpass.sg</a>.'),
    ].join(""),
  });

const referralInvitationEmail = ({
  recipientName,
  senderName,
  referralCode,
  referralLink,
}) =>
  renderEmail({
    title: "Join Junior Pass",
    eyebrow: "A friend invited you",
    preheader: `${senderName} invited you to discover classes on Junior Pass.`,
    content: [
      paragraph(`Hi ${escapeHtml(recipientName)},`),
      paragraph(`${escapeHtml(senderName)} thinks you will love Junior Pass—a place to discover and book enrichment classes for kids in Singapore.`),
      detailCard(`<p style="margin:0 0 8px; color:#1a1a2e; font-family:Arial,sans-serif; font-size:16px; font-weight:700;">Share the reward</p><p style="margin:0 0 14px; color:#555568; font-family:Arial,sans-serif; font-size:15px; line-height:1.65;">Use this referral code when you sign up. After your first qualifying class booking becomes non-refundable, you and ${escapeHtml(senderName)} will each receive 2 credits.</p><p style="margin:0; color:#6d6d7e; font-family:Arial,sans-serif; font-size:13px; line-height:1.55;">Cancelled or refunded bookings do not qualify.</p><p style="margin:16px 0 0; color:#1a1a2e; font-family:Arial,sans-serif; font-size:22px; font-weight:700; letter-spacing:2px; text-align:center;">${escapeHtml(referralCode)}</p>`, "pink"),
      actionButton(referralLink, "Create your account"),
    ].join(""),
    footer: 'Questions? <a href="https://www.juniorpass.sg" style="color:#5793b5; text-decoration:none;">Visit juniorpass.sg</a>',
  });

module.exports = {
  actionButton,
  detailCard,
  escapeHtml,
  paragraph,
  partnerInvitationEmail,
  referralInvitationEmail,
  renderEmail,
};
