import { useEffect, useRef, useState } from "react";
import { Button, Checkbox, Modal, Typography } from "antd";
import { GiftOutlined } from "@ant-design/icons";
import toast from "react-hot-toast";
import { useUserContext } from "./UserContext";
import TopupModal from "./Profile/TopupModal";
import { API_ENDPOINTS, fetchWithAuth } from "../utils/api";
import "./FirstTopupPromotionPrompt.css";

const { Title, Text } = Typography;

type TopupOffer = {
  code: string;
  credits: number;
  rate: number;
  total: number;
};

type TopupOptions = {
  showLoginPrompt: boolean;
  offers: TopupOffer[];
};

const FirstTopupPromotionPrompt = () => {
  const { loginSequence } = useUserContext();
  const handledSequence = useRef(0);
  const [open, setOpen] = useState(false);
  const [offers, setOffers] = useState<TopupOffer[]>([]);
  const [dontShowAgain, setDontShowAgain] = useState(false);
  const [dismissing, setDismissing] = useState(false);
  const [topupOpen, setTopupOpen] = useState(false);
  const [selectedCredits, setSelectedCredits] = useState<number | null>(null);

  useEffect(() => {
    if (loginSequence < 1 || handledSequence.current === loginSequence) return;
    handledSequence.current = loginSequence;
    let active = true;

    const loadPrompt = async () => {
      let lastError: unknown;
      for (let attempt = 0; attempt < 3 && active; attempt += 1) {
        try {
          const response = await fetchWithAuth(API_ENDPOINTS.GET_TOPUP_OPTIONS);
          if (!response.ok) {
            const data = await response.json().catch(() => ({}));
            throw new Error(data.error || `Unable to load first top-up offer (${response.status})`);
          }
          const data = (await response.json()) as TopupOptions;
          if (!active) return;
          if (data.showLoginPrompt && data.offers.length > 0) {
            setOffers(data.offers);
            setDontShowAgain(false);
            setOpen(true);
          }
          return;
        } catch (error) {
          lastError = error;
          if (attempt < 2) {
            await new Promise((resolve) => window.setTimeout(resolve, 750));
          }
        }
      }

      if (active) {
        // Allow the same login event to be checked again after a transient API
        // outage or a development-server restart.
        handledSequence.current = 0;
        console.error("Unable to show first top-up promotion:", lastError);
      }
    };

    loadPrompt();

    return () => {
      active = false;
    };
  }, [loginSequence]);

  const saveDismissal = async () => {
    if (!dontShowAgain) return true;
    setDismissing(true);
    try {
      const response = await fetchWithAuth(API_ENDPOINTS.DISMISS_TOPUP_PROMPT, {
        method: "POST",
      });
      const data = await response.json();
      if (!response.ok) throw new Error(data.error || "Unable to save your preference");
      return true;
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Unable to save your preference");
      return false;
    } finally {
      setDismissing(false);
    }
  };

  const closePrompt = async () => {
    if (!(await saveDismissal())) return;
    setOpen(false);
  };

  const chooseOffer = async (offer: TopupOffer) => {
    if (!(await saveDismissal())) return;
    setSelectedCredits(offer.credits);
    setOpen(false);
    setTopupOpen(true);
  };

  return (
    <>
      <Modal
        open={open}
        onCancel={closePrompt}
        footer={null}
        centered
        width={560}
        maskClosable={false}
        className="first-topup-prompt"
      >
        <div className="first-topup-prompt__hero">
          <span className="first-topup-prompt__icon"><GiftOutlined /></span>
          <Text className="first-topup-prompt__eyebrow">Your first top-up</Text>
          <Title level={2}>Try Junior Pass for less</Title>
          <Text>Choose one introductory credit package and start booking classes.</Text>
        </div>

        <div className="first-topup-prompt__offers">
          {offers.map((offer, index) => (
            <button
              type="button"
              key={offer.code}
              className="first-topup-prompt__offer"
              onClick={() => chooseOffer(offer)}
              disabled={dismissing}
            >
              {index === 1 && <span className="first-topup-prompt__badge">Best value</span>}
              <strong>{offer.credits} credits</strong>
              <span>SGD {offer.rate.toFixed(2)} per credit</span>
              <small>SGD {offer.total.toFixed(2)} total</small>
            </button>
          ))}
        </div>

        <div className="first-topup-prompt__footer">
          <Checkbox
            checked={dontShowAgain}
            onChange={(event) => setDontShowAgain(event.target.checked)}
          >
            Don&apos;t show this again
          </Checkbox>
          <Button onClick={closePrompt} loading={dismissing}>Maybe later</Button>
        </div>
      </Modal>

      <TopupModal
        isTopUpModalOpen={topupOpen}
        setIsTopUpModalOpen={setTopupOpen}
        initialCredits={selectedCredits}
      />
    </>
  );
};

export default FirstTopupPromotionPrompt;
