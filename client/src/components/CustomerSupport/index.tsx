import { useEffect, useState } from "react";
import {
  Alert,
  Button,
  Card,
  Col,
  Form,
  Input,
  Row,
  Select,
  Typography,
} from "antd";
import {
  CheckCircleOutlined,
  ClockCircleOutlined,
  CustomerServiceOutlined,
  MailOutlined,
  SafetyCertificateOutlined,
  SendOutlined,
  UserOutlined,
  WalletOutlined,
} from "@ant-design/icons";
import toast from "react-hot-toast";
import { useUserContext } from "../UserContext";
import { API_ENDPOINTS, fetchWithAuth } from "../../utils/api";
import "./index.css";

const { Title, Text } = Typography;
const { TextArea } = Input;

type SupportFormValues = {
  name: string;
  email: string;
  issue_type: string;
  payment_reference?: string;
  message: string;
};

type SupportResponse = {
  error?: string;
  reference?: string;
};

const issueOptions = [
  { value: "MISSING_CREDITS", label: "Credits missing after top-up" },
  { value: "PAYMENT_FAILED", label: "Payment failed or charged unexpectedly" },
  { value: "BOOKING", label: "Class booking issue" },
  { value: "ACCOUNT_ACCESS", label: "Account or login issue" },
  { value: "CANCELLATION_REFUND", label: "Cancellation or refund" },
  { value: "OTHER", label: "Something else" },
];

type CustomerSupportProps = {
  embedded?: boolean;
};

const CustomerSupport = ({ embedded = false }: CustomerSupportProps) => {
  const { user } = useUserContext();
  const [form] = Form.useForm<SupportFormValues>();
  const [submitting, setSubmitting] = useState(false);
  const [reference, setReference] = useState<string | null>(null);

  useEffect(() => {
    if (user) {
      form.setFieldsValue({ name: user.name, email: user.email });
    }
  }, [form, user]);

  const handleSubmit = async (values: SupportFormValues) => {
    setSubmitting(true);
    try {
      const response = await fetchWithAuth(API_ENDPOINTS.CREATE_SUPPORT_REQUEST, {
        method: "POST",
        body: JSON.stringify(values),
      });
      const result = (await response.json()) as SupportResponse;
      if (!response.ok) {
        throw new Error(result.error || "Unable to submit your request");
      }

      setReference(result.reference || null);
      form.resetFields(["issue_type", "payment_reference", "message"]);
      toast.success("Support request sent");
    } catch (error) {
      toast.error(
        error instanceof Error ? error.message : "Unable to submit your request",
      );
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <section
      className={`customer-support-page${embedded ? " customer-support-page-embedded" : ""}`}
    >
      <div className="customer-support-shell">
        {/* Heading */}
        <div className="customer-support-heading">
          <div className="customer-support-kicker">
            <span className="customer-support-kicker-dot" />
            Junior Pass Support
          </div>
          <Title level={1}>
            How can we help you?
          </Title>
          <p>
            Tell us what happened and our team will investigate. For missing
            credits, include the payment reference shown by HitPay or on your receipt.
          </p>
          <div className="support-trust-chips">
            <span className="support-trust-chip">
              <ClockCircleOutlined /> Replies within 48 hours
            </span>
            <span className="support-trust-chip">
              <CheckCircleOutlined /> Secure &amp; confidential
            </span>
            <span className="support-trust-chip">
              <SafetyCertificateOutlined /> No sensitive data needed
            </span>
          </div>
        </div>

        {/* Grid */}
        <div
          className={`customer-support-grid${embedded ? " customer-support-grid-embedded" : ""}`}
        >
          {/* Info card */}
          <div className="customer-support-info-column">
            <Card className="customer-support-info-card" variant="borderless">
              <div className="support-info-card-top-stripe" />
              <div className="support-info-icon"><WalletOutlined /></div>
              <Title level={3}>Payment or credit issue?</Title>
              <p>
                Your payment reference helps us locate the top-up without asking
                for card details, passwords, or sensitive child information.
              </p>
              <div className="support-safety-note">
                <SafetyCertificateOutlined />
                <span>Never send us your password, OTP, or full card number.</span>
              </div>
              <div className="support-divider" />
              <div className="support-contact-method">
                <span className="support-contact-method-icon"><MailOutlined /></span>
                <div>
                  <Text className="support-contact-method-label">Email us</Text>
                  <a className="support-email-link" href="mailto:admin@juniorpass.sg">
                    admin@juniorpass.sg
                  </a>
                </div>
              </div>
            </Card>
          </div>

          {/* Form card */}
          <div className="customer-support-form-column">
            <Card className="customer-support-form-card" variant="borderless">
              <div className="support-form-header">
                <span className="support-form-header-icon"><CustomerServiceOutlined /></span>
                <div className="support-form-header-text">
                  <Title level={2}>Contact us</Title>
                  <span>Fields marked with an asterisk are required.</span>
                </div>
              </div>

              {reference && (
                <Alert
                  className="support-success-alert"
                  type="success"
                  showIcon
                  message="We received your request"
                  description={<>Keep this reference for follow-up: <strong>{reference}</strong></>}
                  closable
                  onClose={() => setReference(null)}
                />
              )}

              <Form form={form} layout="vertical" onFinish={handleSubmit}>
                <Row gutter={16}>
                  <Col xs={24} md={12}>
                    <Form.Item name="name" label="Name" rules={[{ required: true, message: "Enter your name" }]}>
                      <Input prefix={<UserOutlined />} maxLength={120} />
                    </Form.Item>
                  </Col>
                  <Col xs={24} md={12}>
                    <Form.Item
                      name="email"
                      label="Email"
                      rules={[
                        { required: true, message: "Enter your email" },
                        { type: "email", message: "Enter a valid email" },
                      ]}
                    >
                      <Input prefix={<MailOutlined />} maxLength={255} />
                    </Form.Item>
                  </Col>
                </Row>

                <Form.Item name="issue_type" label="What do you need help with?" rules={[{ required: true, message: "Select an issue" }]}>
                  <Select options={issueOptions} placeholder="Select an issue" />
                </Form.Item>

                <Form.Item name="payment_reference" label="Payment reference (optional)">
                  <Input placeholder="e.g. HitPay or Junior Pass payment reference" maxLength={120} />
                </Form.Item>

                <Form.Item name="message" label="Tell us what happened" rules={[{ required: true, message: "Describe the issue" }]}>
                  <TextArea
                    rows={6}
                    maxLength={3000}
                    showCount
                    placeholder="Include when it happened and what you expected to see."
                  />
                </Form.Item>

                <Button
                  className="support-submit-button"
                  type="primary"
                  htmlType="submit"
                  icon={<SendOutlined />}
                  loading={submitting}
                >
                  Send support request
                </Button>
              </Form>
            </Card>
          </div>
        </div>
      </div>
    </section>
  );
};

export default CustomerSupport;
