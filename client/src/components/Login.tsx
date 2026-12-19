import {
  LockOutlined,
  MailOutlined,
  EyeTwoTone,
  EyeInvisibleOutlined,
  UserOutlined,
  SafetyOutlined,
  ArrowRightOutlined,
  LoadingOutlined,
} from "@ant-design/icons";
import { Button, Divider, Form, Input, Typography, Card } from "antd";
import { GoogleLogin } from "@react-oauth/google";
import { Link, useLocation } from "react-router-dom";
import { useEffect, useRef, useState } from "react";
import toast from "react-hot-toast";
import getBaseURL, { fetchWithAuth, API_ENDPOINTS } from "../utils/api";
import useHandleLogin from "../hooks/useHandleLogin";
import usePageScrollLock from "../hooks/usePageScrollLock";
import CryptoJS from "crypto-js";
import "../Login.css";

const { Title, Text } = Typography;

type LoginLocationState = {
  from?: string;
  fromState?: Record<string, unknown> | null;
};

type LoginValues = {
  email: string;
  password: string;
};

const Login = () => {
  const location = useLocation();
  const locationState = location.state as LoginLocationState | null;
  const from = locationState?.from || "/";
  const fromState = locationState?.fromState;
  const [googleLoading, setGoogleLoading] = useState(false);
  const [isStartingSingpass, setIsStartingSingpass] = useState(false);
  const handledSingpassErrorRef = useRef<string | null>(null);
  usePageScrollLock(googleLoading || isStartingSingpass);
  const { handleResponse, handleGoogleLogin } = useHandleLogin({
    from,
    fromState,
    setLoading: setGoogleLoading,
  });

  useEffect(() => {
    const params = new URLSearchParams(location.search);
    const singpassError = params.get("singpass_error");
    if (!singpassError || handledSingpassErrorRef.current === singpassError) {
      return;
    }
    handledSingpassErrorRef.current = singpassError;

    const messages: Record<string, string> = {
      cancelled: "Singpass sign-in was cancelled.",
      not_registered: "This Singpass identity is not registered with Junior Pass.",
      unavailable: "Singpass sign-in is temporarily unavailable. Please try again.",
      failed: "Singpass sign-in could not be completed. Please try again.",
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

  const handleLogin = async (values: LoginValues): Promise<void> => {
    try {
      const email = values.email.trim().toLowerCase();
      const { password } = values;
      const encryptedPassword = CryptoJS.SHA256(password).toString(
        CryptoJS.enc.Hex
      );
      const loginData = { email, password: encryptedPassword };

      const response = await fetchWithAuth(API_ENDPOINTS.LOGIN, {
        method: "POST",
        body: JSON.stringify(loginData),
      });

      await handleResponse(response, from);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.error(message);
      toast.error(message);
    }
  };

  const errorMessage = (): void => {
    console.error("Google login could not be completed");
  };

  // Starts the backend Singpass Login flow, which creates the PAR/PKCE/DPoP
  // transaction and redirects this browser to the Singpass consent screen.
  const startSingpassLogin = (): void => {
    if (isStartingSingpass) return;

    setIsStartingSingpass(true);
    window.setTimeout(() => {
      window.location.assign(`${getBaseURL()}${API_ENDPOINTS.SINGPASS_LOGIN}`);
    }, 0);
  };

  return (
    <section className="login-page">
      {googleLoading && (
        <div className="google-login-overlay">
          <div className="google-login-spinner">
            <div className="google-logo-wrapper">
              <div className="google-logo-pulse"></div>
              <svg className="google-logo" viewBox="0 0 48 48" width="56" height="56">
                <path fill="#EA4335" d="M24 9.5c3.54 0 6.71 1.22 9.21 3.6l6.85-6.85C35.9 2.38 30.47 0 24 0 14.62 0 6.51 5.38 2.56 13.22l7.98 6.19C12.43 13.72 17.74 9.5 24 9.5z"/>
                <path fill="#4285F4" d="M46.98 24.55c0-1.57-.15-3.09-.38-4.55H24v9.02h12.94c-.58 2.96-2.26 5.48-4.78 7.18l7.73 6c4.51-4.18 7.09-10.36 7.09-17.65z"/>
                <path fill="#FBBC05" d="M10.53 28.59c-.48-1.45-.76-2.99-.76-4.59s.27-3.14.76-4.59l-7.98-6.19C.92 16.46 0 20.12 0 24c0 3.88.92 7.54 2.56 10.78l7.97-6.19z"/>
                <path fill="#34A853" d="M24 48c6.48 0 11.93-2.13 15.89-5.81l-7.73-6c-2.15 1.45-4.92 2.3-8.16 2.3-6.26 0-11.57-4.22-13.47-9.91l-7.98 6.19C6.51 42.62 14.62 48 24 48z"/>
              </svg>
            </div>
            <div className="google-loading-content">
              <h3 className="google-loading-title">Signing in with Google</h3>
              <p className="google-loading-text">Hang tight! We're securely connecting your account...</p>
              <div className="google-loading-dots">
                <span className="dot"></span>
                <span className="dot"></span>
                <span className="dot"></span>
              </div>
            </div>
          </div>
        </div>
      )}
      <div className="login-container">
        <Card className="login-card" bordered={false}>
          {/* Header Section */}
          <div className="login-header">
            <div className="login-icon-wrapper">
              <UserOutlined className="login-icon" />
            </div>
            <Title level={2} className="login-title">
              Welcome Back
            </Title>
            <Text className="login-subtitle">
              Sign in to access your Junior Pass account
            </Text>
          </div>

          {/* Google Login */}
          <div className="google-login-wrapper">
            <GoogleLogin
              onSuccess={handleGoogleLogin}
              onError={errorMessage}
              theme="outline"
              size="large"
              width="100%"
              text="signin_with"
            />
          </div>

          <div className="singpass-login-wrapper">
            <button
              className="singpass-login-button"
              onClick={startSingpassLogin}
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
                  src="https://res.cloudinary.com/dapnjtaoz/image/upload/v1797472825/log_in_with_singpass_full_white_with_outline_khp5ej.svg"
                  alt="Log in with Singpass"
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

          <Divider className="login-divider">
            <Text className="divider-text">or continue with email</Text>
          </Divider>

          {/* Login Form */}
          <Form
            name="normal_login"
            className="login-form"
            autoComplete="on"
            initialValues={{
              remember: true,
            }}
            onFinish={handleLogin}
            layout="vertical"
          >
            <Form.Item
              name="email"
              label={<Text strong>Email Address</Text>}
              rules={[
                {
                  required: true,
                  message: "Please enter your email address",
                },
                {
                  type: "email",
                  message: "Please enter a valid email address",
                },
              ]}
            >
              <Input
                prefix={<MailOutlined className="input-icon" />}
                type="email"
                autoComplete="email"
                size="large"
                className="login-input"
              />
            </Form.Item>

            <Form.Item
              name="password"
              label={<Text strong>Password</Text>}
              rules={[
                {
                  required: true,
                  message: "Please enter your password",
                },
              ]}
            >
              <Input.Password
                prefix={<LockOutlined className="input-icon" />}
                type="password"
                autoComplete="current-password"
                size="large"
                className="login-input"
                iconRender={(visible) =>
                  visible ? <EyeTwoTone /> : <EyeInvisibleOutlined />
                }
              />
            </Form.Item>

            <Form.Item className="forgot-password-wrapper">
              <Link to="/forgot-password" className="forgot-password-link">
                <SafetyOutlined /> Forgot password?
              </Link>
            </Form.Item>

            <Form.Item className="submit-button-wrapper">
              <Button
                type="primary"
                htmlType="submit"
                size="large"
                className="login-submit-btn"
                icon={<ArrowRightOutlined />}
              >
                Sign In
              </Button>
            </Form.Item>
          </Form>

          {/* Footer Links */}
          <div className="login-footer">
            <Divider className="footer-divider" />
            <div className="footer-links">
              <Text className="footer-text">
                Don't have an account?{" "}
                <Link to="/register" className="register-link">
                  Create Account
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
                Partner Login →
              </Link>
            </div>
          </div>
        </Card>
      </div>
    </section>
  );
};
export default Login;
