import { useEffect, useState } from "react";
import {
  Button,
  Divider,
  Form,
  Input,
  Modal,
  Skeleton,
  Tag,
  Typography,
} from "antd";
import {
  CheckCircleOutlined,
  ClockCircleOutlined,
  CopyOutlined,
  GiftOutlined,
  LinkOutlined,
  MailOutlined,
  StarOutlined,
  ThunderboltOutlined,
  UserAddOutlined,
} from "@ant-design/icons";
import { useUserContext } from "../UserContext";
import toast from "react-hot-toast";
import { fetchWithAuth, API_ENDPOINTS } from "../../utils/api";
import "./Referrals.css";

const { Text, Title } = Typography;

type ReferralStats = {
  total_referrals?: number;
  completed_referrals?: number;
  pending_referrals?: number;
  total_credits_earned?: number;
  sent_invitations?: number;
};

type RecentReferral = {
  id?: string;
  referee_email: string;
  referee_name?: string;
  status: string;
  created_at: string;
  pending_booking_id?: string;
  qualifies_at?: string;
};

type RecentInvitation = {
  recipient_name: string;
  recipient_email: string;
  sent_at: string;
};

type ReferralActivity =
  | { kind: "invitation"; occurredAt: string; invitation: RecentInvitation }
  | { kind: "referral"; occurredAt: string; referral: RecentReferral };

type ReferralData = {
  reward_amount?: number;
  referral_code: string;
  stats?: ReferralStats;
  recent_referrals?: RecentReferral[];
  recent_invitations?: RecentInvitation[];
};

type ShareEmailValues = { email: string; recipient_name?: string };
type ShareEmailError = { error?: string; retry_after_seconds?: number };

const formatCooldown = (seconds: number): string => {
  const totalMinutes = Math.max(1, Math.ceil(seconds / 60));
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  if (hours === 0) return `${minutes} minute${minutes === 1 ? "" : "s"}`;
  if (minutes === 0) return `${hours} hour${hours === 1 ? "" : "s"}`;
  return `${hours}h ${minutes}m`;
};

const formatActivityDate = (value: string): string =>
  new Date(value).toLocaleDateString("en-SG", {
    month: "short",
    day: "numeric",
    year: "numeric",
  });

const Referrals = () => {
  const { user } = useUserContext();
  const [referralData, setReferralData] = useState<ReferralData | null>(null);
  const [loading, setLoading] = useState(true);
  const [shareModalOpen, setShareModalOpen] = useState(false);
  const [copied, setCopied] = useState(false);
  const [form] = Form.useForm();

  useEffect(() => {
    if (!user) return undefined;

    let cancelled = false;

    const fetchReferralData = async () => {
      setLoading(true);
      try {
        const res = await fetchWithAuth(API_ENDPOINTS.MY_REFERRAL);
        if (res.ok) {
          const data = (await res.json()) as ReferralData;
          if (!cancelled) setReferralData(data);
        } else if (!cancelled) {
          toast.error("Failed to fetch referral data");
        }
      } catch {
        if (!cancelled) toast.error("Error fetching referral data");
      } finally {
        if (!cancelled) setLoading(false);
      }
    };

    fetchReferralData();
    return () => {
      cancelled = true;
    };
  }, [user]);

  const copyToClipboard = async (text: string, message: string): Promise<void> => {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      toast.success(message);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      toast.error("Failed to copy");
    }
  };

  const handleShareEmail = async (values: ShareEmailValues): Promise<void> => {
    try {
      const res = await fetchWithAuth(API_ENDPOINTS.SHARE_REFERRAL_EMAIL, {
        method: "POST",
        body: JSON.stringify({
          email: values.email,
          recipient_name: values.recipient_name,
        }),
      });

      if (res.ok) {
        toast.success("Invitation sent!");
        setShareModalOpen(false);
        form.resetFields();
        const refreshed = await fetchWithAuth(API_ENDPOINTS.MY_REFERRAL);
        if (refreshed.ok) {
          setReferralData((await refreshed.json()) as ReferralData);
        }
      } else {
        const error = (await res.json().catch(() => ({}))) as ShareEmailError;
        if (res.status === 429 && error.retry_after_seconds) {
          toast.error(
            `We already sent an invitation to this address. Try again in ${formatCooldown(error.retry_after_seconds)}.`,
          );
        } else {
          toast.error(error.error || "We could not send the invitation. Please try again.");
        }
      }
    } catch {
      toast.error("Error sending invitation");
    }
  };

  const closeShareModal = () => {
    setShareModalOpen(false);
    form.resetFields();
  };

  const rewardAmount = referralData?.reward_amount || 2;
  const stats = referralData?.stats || {};
  const recentReferrals = referralData?.recent_referrals || [];
  const recentInvitations = referralData?.recent_invitations || [];
  const recentActivity: ReferralActivity[] = [
    ...recentInvitations.map((invitation) => ({
      kind: "invitation" as const,
      occurredAt: invitation.sent_at,
      invitation,
    })),
    ...recentReferrals.map((referral) => ({
      kind: "referral" as const,
      occurredAt: referral.created_at,
      referral,
    })),
  ]
    .sort(
      (first, second) =>
        new Date(second.occurredAt).getTime() -
        new Date(first.occurredAt).getTime(),
    )
    .slice(0, 10);
  const hasReferralActivity = recentActivity.length > 0;
  const referralLink = `${window.location.origin}/register?referral_code=${referralData?.referral_code || ""}`;

  const statItems = [
    {
      key: "total",
      icon: <UserAddOutlined />,
      value: stats.sent_invitations || 0,
      label: "Invitations sent",
      color: "primary",
    },
    {
      key: "completed",
      icon: <CheckCircleOutlined />,
      value: stats.completed_referrals || 0,
      label: "Rewards unlocked",
      color: "success",
    },
    {
      key: "pending",
      icon: <ClockCircleOutlined />,
      value: stats.pending_referrals || 0,
      label: "Awaiting qualification",
      color: "warning",
    },
    {
      key: "earned",
      icon: <GiftOutlined />,
      value: stats.total_credits_earned || 0,
      label: "Credits earned",
      color: "reward",
    },
  ];

  const steps = [
    {
      icon: <LinkOutlined />,
      name: "Share your invite",
      desc: "Send your code or referral link to a friend.",
    },
    {
      icon: <UserAddOutlined />,
      name: "Your friend joins",
      desc: "They register for Junior Pass using your code.",
    },
    {
      icon: <ThunderboltOutlined />,
      name: "They book a class",
      desc: "Their first confirmed booking must become non-refundable.",
    },
    {
      icon: <GiftOutlined />,
      name: "You both earn credits",
      desc: `${rewardAmount} credits are added to each account.`,
    },
  ];

  return (
    <div className="rf-page fade-in">
      <div className="rf-page-header">
        <div>
          <Title level={3} className="rf-page-title">
            <StarOutlined /> Referrals
          </Title>
          <Text className="rf-page-sub">
            Invite friends to Junior Pass and earn credits together.
          </Text>
        </div>
        <span className="rf-reward-chip">
          <GiftOutlined /> {rewardAmount} credits each
        </span>
      </div>

      {loading ? (
        <Skeleton
          active
          avatar
          className="rf-loading-skeleton"
          paragraph={{ rows: 18 }}
        />
      ) : (
        referralData && (
          <>
            <section className="rf-hero">
              <div className="rf-hero-copy">
                <span className="rf-hero-kicker">
                  <ThunderboltOutlined /> Refer and earn
                </span>
                <h3>Refer a friend - both earn {rewardAmount} credits</h3>
                <p>
                  After your friend’s first qualifying class booking becomes
                  non-refundable, {rewardAmount} credits are added to each wallet.
                </p>

                <div className="rf-benefits">
                  <span>
                    <CheckCircleOutlined /> No limit on invitations
                  </span>
                  <span>
                    <CheckCircleOutlined /> Rewards are added automatically
                  </span>
                </div>
              </div>

              <div className="rf-share-panel">
                <div className="rf-share-label">Your referral code</div>
                <button
                  type="button"
                  className={`rf-code-button ${copied ? "copied" : ""}`}
                  onClick={() =>
                    copyToClipboard(referralData.referral_code, "Code copied!")
                  }
                >
                  <span className="rf-code-value">
                    {referralData.referral_code}
                  </span>
                  <span className="rf-code-copy">
                    {copied ? <CheckCircleOutlined /> : <CopyOutlined />}
                    {copied ? "Copied" : "Copy"}
                  </span>
                </button>

                <Button
                  type="primary"
                  icon={<MailOutlined />}
                  onClick={() => setShareModalOpen(true)}
                  className="profile-action-btn rf-invite-btn"
                  block
                >
                  Invite friends via email
                </Button>

                <button
                  type="button"
                  className="rf-copy-link-btn"
                  onClick={() =>
                    copyToClipboard(referralLink, "Referral link copied!")
                  }
                >
                  <LinkOutlined /> Copy referral link
                </button>
              </div>
            </section>

            <div className="rf-stats-grid">
              {statItems.map((item) => (
                <div className="rf-stat-card" key={item.key}>
                  <div className={`rf-stat-icon ${item.color}`}>
                    {item.icon}
                  </div>
                  <div>
                    <span className="rf-stat-value">{item.value}</span>
                    <span className="rf-stat-label">{item.label}</span>
                  </div>
                </div>
              ))}
            </div>

            <div className="rf-content-grid">
              <section className="rf-panel rf-referrals-panel">
                <div className="rf-panel-header">
                  <div>
                    <span className="rf-panel-eyebrow">Activity</span>
                    <h4>Referral activity</h4>
                  </div>
                  {hasReferralActivity && (
                    <span className="rf-count-pill">
                      {recentActivity.length}{recentActivity.length === 10 ? "+" : ""} recent
                    </span>
                  )}
                </div>

                {!hasReferralActivity ? (
                  <div className="rf-empty">
                    <span className="rf-empty-icon">
                      <UserAddOutlined />
                    </span>
                    <h5>Your first reward starts here</h5>
                    <p>
                      Invite a friend and track their progress in this space.
                    </p>
                    <Button
                      type="primary"
                      icon={<MailOutlined />}
                      className="profile-action-btn rf-empty-action"
                      onClick={() => setShareModalOpen(true)}
                    >
                      Send first invite
                    </Button>
                  </div>
                ) : (
                  <div className="rf-list-body">
                    {recentActivity.map((activity) => {
                      if (activity.kind === "invitation") {
                        const { invitation } = activity;
                        return (
                          <div
                            className="rf-referral-item rf-referral-item--invitation"
                            key={`${invitation.recipient_email}-${invitation.sent_at}`}
                          >
                            <span className="rf-referral-avatar rf-referral-avatar--invitation">
                              <MailOutlined />
                            </span>
                            <div className="rf-referral-info">
                              <div className="rf-referral-row">
                                <span className="rf-referral-name">
                                  {invitation.recipient_name || "Friend"}
                                </span>
                                <Tag className="rf-status-tag rf-status-tag--sent">
                                  Invite sent
                                </Tag>
                              </div>
                              <span className="rf-referral-email">
                                {invitation.recipient_email}
                              </span>
                            </div>
                            <div className="rf-referral-reward rf-referral-reward--invitation">
                              <strong>Awaiting sign-up</strong>
                              <span>{formatActivityDate(invitation.sent_at)}</span>
                            </div>
                          </div>
                        );
                      }

                      const { referral } = activity;
                      return (
                        <div
                          className="rf-referral-item"
                          key={referral.id || referral.referee_email}
                        >
                          <span className="rf-referral-avatar">
                            {referral.referee_name?.charAt(0)?.toUpperCase() ||
                              "?"}
                          </span>
                          <div className="rf-referral-info">
                            <div className="rf-referral-row">
                              <span className="rf-referral-name">
                                {referral.referee_name}
                              </span>
                              <Tag
                                color={
                                  referral.status === "completed"
                                    ? "success"
                                    : "warning"
                                }
                                icon={
                                  referral.status === "completed" ? (
                                    <CheckCircleOutlined />
                                  ) : (
                                    <ClockCircleOutlined />
                                  )
                                }
                                className="rf-status-tag"
                              >
                                {referral.status === "completed"
                                  ? "completed"
                                  : referral.pending_booking_id
                                    ? "Booked"
                                    : "Pending"}
                              </Tag>
                            </div>
                            <span className="rf-referral-email">
                              {referral.referee_email}
                            </span>
                          </div>
                          <div className="rf-referral-reward">
                            <strong
                              className={
                                referral.status === "completed" ? "" : "pending"
                              }
                            >
                              {referral.status === "completed" ? (
                                <>
                                  <GiftOutlined /> +{rewardAmount}
                                </>
                              ) : (
                                <>
                                  <ClockCircleOutlined /> {referral.pending_booking_id
                                    ? "Awaiting non-refundable date"
                                    : "Awaiting booking"}
                                </>
                              )}
                            </strong>
                            <span>
                              {referral.pending_booking_id && referral.qualifies_at
                                ? `Eligible ${formatActivityDate(referral.qualifies_at)}`
                                : formatActivityDate(referral.created_at)}
                            </span>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )}
              </section>

              <aside className="rf-panel rf-how-panel">
                <div className="rf-panel-header">
                  <div>
                    <span className="rf-panel-eyebrow">Four simple steps</span>
                    <h4>How it works</h4>
                  </div>
                </div>

                <div className="rf-timeline">
                  {steps.map((step, index) => (
                    <div className="rf-step" key={step.name}>
                      <div className="rf-step-marker">
                        <span>{step.icon}</span>
                        <small>{index + 1}</small>
                      </div>
                      <div>
                        <h5>{step.name}</h5>
                        <p>{step.desc}</p>
                      </div>
                    </div>
                  ))}
                </div>
              </aside>
            </div>
          </>
        )
      )}

      <Modal
        title={null}
        open={shareModalOpen}
        onCancel={closeShareModal}
        footer={null}
        width={480}
        centered
        className="rf-modal"
      >
        <div className="rf-modal-heading">
          <span className="rf-modal-icon">
            <MailOutlined />
          </span>
          <div>
            <h3>Invite a friend</h3>
            <p>We’ll email them your personal Junior Pass invitation.</p>
          </div>
        </div>

        <Form
          form={form}
          layout="vertical"
          onFinish={handleShareEmail}
          className="rf-share-form"
        >
          <Form.Item
            label="Friend’s name"
            name="recipient_name"
            rules={[{ required: true, message: "Name required" }]}
          >
            <Input placeholder="Jane Doe" size="large" />
          </Form.Item>
          <Form.Item
            label="Friend’s email"
            name="email"
            rules={[
              { required: true, message: "Email required" },
              { type: "email", message: "Invalid email" },
            ]}
          >
            <Input placeholder="jane@example.com" size="large" />
          </Form.Item>
          <Form.Item className="rf-modal-submit-item">
            <Button
              type="primary"
              htmlType="submit"
              block
              className="rf-modal-submit"
            >
              Send invitation
            </Button>
          </Form.Item>
        </Form>

        <Divider className="rf-modal-divider">Or share a link</Divider>

        <div className="rf-share-link-block">
          <span>Referral link</span>
          <div className="rf-share-link-row">
            <Input value={referralLink} readOnly />
            <Button
              icon={<CopyOutlined />}
              aria-label="Copy referral link"
              onClick={() =>
                copyToClipboard(referralLink, "Referral link copied!")
              }
            />
          </div>
        </div>
      </Modal>
    </div>
  );
};

export default Referrals;
