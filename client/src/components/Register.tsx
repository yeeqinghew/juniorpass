import { useState, useEffect, useRef } from "react";
import {
  LockOutlined,
  UserOutlined,
  PhoneOutlined,
  MailOutlined,
  EyeTwoTone,
  EyeInvisibleOutlined,
  UserAddOutlined,
  ArrowRightOutlined,
  GiftOutlined,
  LoadingOutlined,
} from "@ant-design/icons";
import { Button, Form, Input, Typography, Divider, Card, Alert } from "antd";
import { Link, useNavigate, useLocation } from "react-router-dom";
import toast from "react-hot-toast";
import { GoogleLogin } from "@react-oauth/google";
import getBaseURL, { fetchWithAuth, API_ENDPOINTS } from "../utils/api";
import { strongPasswordRule } from "../utils/passwordValidation";
import useHandleLogin from "../hooks/useHandleLogin";
import usePageScrollLock from "../hooks/usePageScrollLock";
import "../Login.css";

const { Title, Text } = Typography;

type RegistrationValues = {
  name: string;
  email: string;
  phoneNumber: string;
  password: string;
  referral_code?: string;
};

type RegistrationFieldChange = Partial<RegistrationValues>;
type ReferralValidationResponse = { valid?: boolean };
type EmailAvailabilityResponse = { available?: boolean; message?: string };

const Register = () => {
  const [registerForm] = Form.useForm();
  const navigate = useNavigate();
  const location = useLocation();

  // UI State
  const [isSendingOTP, setIsSendingOTP] = useState(false);
  const [googleLoading, setGoogleLoading] = useState(false);
  const [isStartingSingpass, setIsStartingSingpass] = useState(false);
  const [isEmailValid, setIsEmailValid] = useState(false);
  const [isEmailDuplicate, setIsEmailDuplicate] = useState(false);
  const handledSingpassErrorRef = useRef<string | null>(null);

  // Referral State
  const [referralCode, setReferralCode] = useState<string | null>(null);
  const { handleGoogleLogin } = useHandleLogin({
    from: "/profile",
    setLoading: setGoogleLoading,
  });
  usePageScrollLock(googleLoading || isStartingSingpass);

  // Check for referral code in URL on mount
  useEffect(() => {
    const params = new URLSearchParams(location.search);
    const code = params.get('referral_code');

    if (code) {
      validateReferralCode(code);
    }
  }, [location]);

  useEffect(() => {
    const params = new URLSearchParams(location.search);
    const singpassError = params.get("singpass_error");
    if (
      !singpassError ||
      handledSingpassErrorRef.current === singpassError
    ) {
      return;
    }
    handledSingpassErrorRef.current = singpassError;

    const messages: Record<string, string> = {
      cancelled: "Singpass registration was cancelled.",
      email_in_use: "This email is already registered with Junior Pass.",
      missing_profile: "Singpass could not provide the information needed to register.",
      unavailable: "Singpass registration is temporarily unavailable. Please try again.",
      failed: "Singpass registration could not be completed. Please try again.",
    };
    toast.error(messages[singpassError] || messages.failed);
    params.delete("singpass_error");
    const search = params.toString();
    window.history.replaceState(
      null,
      "",
      `${location.pathname}${search ? `?${search}` : ""}`,
    );
  }, [location.pathname, location.search]);

  useEffect(() => {
    // Browser Back can restore this page from bfcache with stale loading state.
    const resetSingpassLoading = () => setIsStartingSingpass(false);
    window.addEventListener("pageshow", resetSingpassLoading);
    return () => window.removeEventListener("pageshow", resetSingpassLoading);
  }, []);

  // Validate referral code with backend
  const validateReferralCode = async (code: string): Promise<string | null> => {
    const normalizedCode = code.trim().toUpperCase();
    if (!normalizedCode) return null;

    try {
      const response = await fetchWithAuth(API_ENDPOINTS.REGISTER_WITH_CODE, {
        method: "POST",
        body: JSON.stringify({ referral_code: normalizedCode }),
      });

      const data = (await response.json()) as ReferralValidationResponse;

      if (response.ok && data.valid) {
        setReferralCode(normalizedCode);
        registerForm.setFieldValue("referral_code", normalizedCode);
        return normalizedCode;
      } else {
        return null;
      }
    } catch (error) {
      console.error("Error validating referral code:", error);
      return null;
    }
  };

  // Handle Form Submission
  const onNext = async (values: RegistrationValues): Promise<void> => {
    if (!isEmailValid) {
      toast.error("Please enter a valid email.");
      return;
    }

    setIsSendingOTP(true);
    try {
      const email = values.email;
      const enteredReferralCode = String(values.referral_code || "").trim();
      let appliedReferralCode = referralCode;

      if (enteredReferralCode) {
        appliedReferralCode = await validateReferralCode(enteredReferralCode);
        if (!appliedReferralCode) {
          toast.error("Enter a valid referral code or leave the field blank.");
          return;
        }
      }

      // API: Check if email is already registered
      const checkEmailResponse = await fetchWithAuth(API_ENDPOINTS.CHECK_EMAIL, {
        method: "POST",
        body: JSON.stringify({ email }),
      });

      const checkEmailData = (await checkEmailResponse.json()) as EmailAvailabilityResponse;

      if (!checkEmailResponse.ok || !checkEmailData.available) {
        setIsEmailDuplicate(true);
        setIsSendingOTP(false);
        toast.error(
          checkEmailData.message || "This email is already registered."
        );
        return;
      }

      setIsEmailDuplicate(false);

      // Navigate to OTP Screen with form values and referral code
      navigate("/verify-otp", {
        state: {
          ...values,
          referral_code: appliedReferralCode,
        }
      });
    } catch {
      toast.error("Failed to verify email. Please try again.");
    } finally {
      setIsSendingOTP(false);
    }
  };

  // Validate email format on change
  const onFormValuesChange = (changedValues: RegistrationFieldChange): void => {
    if (changedValues.email) {
      const email = changedValues.email;
      const emailValid = /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);
      setIsEmailValid(emailValid);
      setIsEmailDuplicate(false);
    }
    if (changedValues.referral_code !== undefined) {
      setReferralCode(null);
    }
  };

  // Starts the backend MyInfo registration flow, which creates the PAR/PKCE/DPoP
  // transaction and redirects this browser to the Singpass consent screen.
  const startSingpassRegistration = (): void => {
    if (isStartingSingpass) return;

    setIsStartingSingpass(true);
    window.setTimeout(() => {
      window.location.assign(`${getBaseURL()}${API_ENDPOINTS.SINGPASS_REGISTER}`);
    }, 0);
  };

  return (
    <section className="register-page">
      <div className="register-container">
        <Card className="register-card" bordered={false}>
          {/* Header Section */}
          <div className="register-header">
            <div className="register-icon-wrapper">
              <UserAddOutlined className="register-icon" />
            </div>
            <Title level={2} className="register-title">
              Create Account
            </Title>
            <Text className="register-subtitle">
              Join Junior Pass to explore amazing learning opportunities
            </Text>
          </div>

          {/* Referral Code Active Banner */}
          {referralCode && (
            <Alert
              message="🎁 Referral Code Active!"
              description={`You're registering with referral code ${referralCode}. You and your referrer will each receive 2 credits after your first qualifying class booking becomes non-refundable.`}
              type="success"
              showIcon
              icon={<GiftOutlined />}
              style={{ marginBottom: 16 }}
            />
          )}

          {/* Google Login */}
          <div className="google-login-wrapper">
            <GoogleLogin
              onSuccess={(credential) =>
                handleGoogleLogin(
                  credential,
                  registerForm.getFieldValue("referral_code"),
                )
              }
              onError={() => toast.error("Google sign-up could not be completed.")}
              theme="outline"
              size="large"
              width="100%"
              text="signup_with"
            />
          </div>

          <div className="singpass-login-wrapper">
            <button
              className="singpass-login-button"
              onClick={startSingpassRegistration}
              disabled={isStartingSingpass}
              aria-busy={isStartingSingpass}
            >
              {isStartingSingpass ? (
                <span className="singpass-loading-content">
                  <LoadingOutlined aria-hidden="true" />
                  Connecting to Singpass…
                </span>
              ) : (
                <img
                  src="https://res.cloudinary.com/dapnjtaoz/image/upload/v1797472835/register_with_singpass_white_with_outline_cywpfa.svg"
                  alt="Register with Singpass"
                  className="singpass-button-img"
                />
              )}
            </button>
            {isStartingSingpass && (
              <span className="singpass-loading-message" role="status">
                Redirecting securely…
              </span>
            )}
          </div>

          <Divider className="register-divider">
            <Text className="divider-text">or register with email</Text>
          </Divider>

          {/* Registration Form */}
          <Form
            name="register"
            form={registerForm}
            className="register-form"
            onFinish={onNext}
            onValuesChange={onFormValuesChange}
            layout="vertical"
          >
            <Form.Item
              name="name"
              label={<Text strong>Full Name</Text>}
              rules={[
                { required: true, message: "Please enter your full name" },
                { min: 2, message: "Name must be at least 2 characters" },
              ]}
            >
              <Input
                prefix={<UserOutlined className="input-icon" />}
                size="large"
                className="register-input"
              />
            </Form.Item>

            <Form.Item
              name="phoneNumber"
              label={<Text strong>Phone Number</Text>}
              rules={[
                { required: true, message: "Please enter your phone number" },
                {
                  pattern: /^[689]\d{7}$/,
                  message: "Please enter a valid Singapore phone number",
                },
              ]}
            >
              <Input
                prefix={<PhoneOutlined className="input-icon" />}
                size="large"
                className="register-input"
                maxLength={8}
              />
            </Form.Item>

            <Form.Item
              name="email"
              label={<Text strong>Email Address</Text>}
              rules={[
                { required: true, message: "Please enter your email address" },
                { type: "email", message: "Please enter a valid email address" },
              ]}
              help={isEmailDuplicate && "This email is already registered"}
              validateStatus={isEmailDuplicate ? "error" : ""}
            >
              <Input
                prefix={<MailOutlined className="input-icon" />}
                type="email"
                size="large"
                className="register-input"
              />
            </Form.Item>

            <Form.Item
              name="referral_code"
              label={<Text strong>Referral Code <span className="register-optional-label">(Optional)</span></Text>}
              normalize={(value) => String(value || "").toUpperCase().replace(/\s/g, "")}
            >
              <Input
                prefix={<GiftOutlined className="input-icon" />}
                size="large"
                className="register-input"
                maxLength={10}
                placeholder="Enter a friend’s referral code"
              />
            </Form.Item>

            {isEmailDuplicate && (
              <Alert
                message="Email Already Registered"
                description={
                  <span>
                    This email is already in use. Please{" "}
                    <Link to="/login">login</Link> or use a different email.
                  </span>
                }
                type="error"
                showIcon
                className="register-error-alert"
              />
            )}

            <Form.Item
              name="password"
              label={<Text strong>Password</Text>}
              rules={[
                { required: true, message: "Please create a password" },
                strongPasswordRule,
              ]}
            >
              <Input.Password
                prefix={<LockOutlined className="input-icon" />}
                type="password"
                size="large"
                className="register-input"
                iconRender={(visible) =>
                  visible ? <EyeTwoTone /> : <EyeInvisibleOutlined />
                }
              />
            </Form.Item>

            <Form.Item
              name="confirmPassword"
              label={<Text strong>Confirm Password</Text>}
              dependencies={["password"]}
              rules={[
                { required: true, message: "Please confirm your password" },
                ({ getFieldValue }) => ({
                  validator(_, value) {
                    if (!value || getFieldValue("password") === value) {
                      return Promise.resolve();
                    }
                    return Promise.reject(
                      new Error("Passwords do not match")
                    );
                  },
                }),
              ]}
            >
              <Input.Password
                prefix={<LockOutlined className="input-icon" />}
                type="password"
                size="large"
                className="register-input"
                iconRender={(visible) =>
                  visible ? <EyeTwoTone /> : <EyeInvisibleOutlined />
                }
              />
            </Form.Item>

            <Form.Item className="submit-button-wrapper">
              <Button
                type="primary"
                htmlType="submit"
                size="large"
                className="register-submit-btn"
                loading={isSendingOTP}
                disabled={isSendingOTP || isEmailDuplicate}
                icon={<ArrowRightOutlined />}
              >
                Continue to Verification
              </Button>
            </Form.Item>
          </Form>

          {/* Footer Links */}
          <div className="register-footer">
            <Divider className="footer-divider" />
            <div className="footer-links">
              <Text className="footer-text">
                Already have an account?{" "}
                <Link to="/login" className="login-link">
                  Sign In
                </Link>
              </Text>
            </div>
            <div className="partner-login-wrapper">
              <Text className="partner-text">Are you a partner? </Text>
              <Link
                to="https://partner.juniorpass.sg"
                className="partner-link"
                target="_blank"
                rel="noopener noreferrer"
              >
                Partner Registration →
              </Link>
            </div>
          </div>
        </Card>
      </div>
    </section>
  );
};

export default Register;
