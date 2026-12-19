import { useEffect, useState } from "react";
import { useNavigate, useParams } from "react-router-dom";
import {
  Card,
  List,
  Typography,
  Rate,
  Tabs,
  Avatar,
  Row,
  Col,
  Tag,
  Space,
  Spin,
  Empty,
  Button,
  Image,
} from "antd";
import {
  PhoneOutlined,
  GlobalOutlined,
  TagOutlined,
  CalendarOutlined,
  StarOutlined,
  BookOutlined,
  UserOutlined,
  ShopOutlined,
  EnvironmentOutlined,
  SafetyCertificateFilled,
} from "@ant-design/icons";
import { fetchWithAuth, API_ENDPOINTS } from "../../utils/api";
import { safeExternalHttpsUrl } from "../../utils/safeUrl";
import { sortAgeGroupNames } from "../../utils/ageGroups";
import "./index.css";

const { Title, Text, Paragraph } = Typography;

type PartnerDetails = {
  partner_name?: string;
  description?: string;
  contact_number?: string;
  email?: string;
  website?: string;
  categories?: string[];
  created_at?: string;
  picture?: string;
  is_singpass_business_verified?: boolean;
};

type PartnerListing = {
  listing_id: string;
  listing_title: string;
  images?: string[] | string;
  age_groups?: string[] | string;
  credit?: number;
  rating?: number;
};

type PartnerOutlet = {
  outlet_id: string;
  outlet_name: string;
  available_class_count?: number;
  address?: unknown;
  nearest_mrt?: string;
  description?: string;
  images?: string[];
};

type PartnerReview = {
  rating: number;
  created_at: string;
  comment?: string;
};

type PartnerResponse = {
  success?: boolean;
  data?: {
    partner?: PartnerDetails;
    listings?: PartnerListing[];
    outlets?: PartnerOutlet[];
    reviews?: PartnerReview[];
  };
};

const Partner = () => {
  const [partner, setPartner] = useState<PartnerDetails>({});
  const [listings, setListings] = useState<PartnerListing[]>([]);
  const [outlets, setOutlets] = useState<PartnerOutlet[]>([]);
  const [reviews, setReviews] = useState<PartnerReview[]>([]);
  const [loading, setLoading] = useState(true);
  const { partnerId } = useParams();
  const navigate = useNavigate();
  const safeWebsite = safeExternalHttpsUrl(partner.website);

  const getPartnerDetails = async () => {
    setLoading(true);
    try {
      const response = await fetchWithAuth(API_ENDPOINTS.GET_PARTNER(partnerId));
      const { success, data } = (await response.json()) as PartnerResponse;

      if (success) {
        setPartner(data?.partner || {});
        setListings(data?.listings || []);
        setOutlets(data?.outlets || []);
        setReviews(data?.reviews || []);
      }
    } catch (err) {
      console.error(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    getPartnerDetails();
  }, [partnerId]);

  const formatDate = (dateString?: string): string => {
    if (!dateString) return "N/A";
    return new Date(dateString).toLocaleDateString("en-US", {
      year: "numeric",
      month: "long",
    });
  };

  const getCategoryColor = (category: string): string => {
    const colors: Record<string, string> = {
      Sports: "blue",
      Music: "purple",
    };
    return colors[category] || "default";
  };

  const getListingImage = (listing: PartnerListing): string | null => {
    if (!listing?.images) return null;
    try {
      // Handle if images is a JSON string
      const images =
        typeof listing.images === "string"
          ? JSON.parse(listing.images)
          : listing.images;
      return Array.isArray(images) ? images[0] : null;
    } catch {
      return null;
    }
  };

  const parseArray = (value: unknown): string[] => {
    if (Array.isArray(value)) return value.filter((item): item is string => typeof item === "string");
    if (!value) return [];
    try {
      const parsed = JSON.parse(String(value));
      return Array.isArray(parsed)
        ? parsed.filter((item): item is string => typeof item === "string")
        : [];
    } catch {
      return [];
    }
  };

  const getOutletAddress = (value: unknown): string => {
    if (!value) return "Address not provided";
    try {
      const parsed = typeof value === "string" ? JSON.parse(value) : value;
      if (typeof parsed === "object" && parsed !== null) {
        const address = parsed as { ADDRESS?: string; SEARCHVAL?: string };
        return address.ADDRESS || address.SEARCHVAL || "Address not provided";
      }
      return String(value);
    } catch {
      return String(value);
    }
  };

  const getAgeGroups = (listing: PartnerListing): string[] => {
    if (!listing?.age_groups) return [];
    try {
      // Handle if age_groups is a JSON string
      const ageGroups =
        typeof listing.age_groups === "string"
          ? JSON.parse(listing.age_groups)
          : listing.age_groups;
      return Array.isArray(ageGroups)
        ? ageGroups.filter((item): item is string => typeof item === "string")
        : [];
    } catch {
      return [];
    }
  };

  const averageRating =
    reviews.length > 0
      ? Number(
          (
            reviews.reduce((sum, review) => sum + review.rating, 0) /
            reviews.length
          ).toFixed(1),
        )
      : 0;

  const tabItems = [
    {
      key: "about",
      label: (
        <span>
          <ShopOutlined /> About
        </span>
      ),
      children: (
        <div className="partner-about-section">
          {/* About Description */}
          <Card className="about-card" bordered={false}>
            <Title level={5} className="about-card-title">
              About {partner?.partner_name}
            </Title>
            <Paragraph className="about-description">
              {partner?.description || "No description available."}
            </Paragraph>
          </Card>

          <div className="partner-details-grid">
            <div className="partner-detail-item">
              <PhoneOutlined aria-hidden="true" />
              <div>
                <span className="partner-detail-label">Phone</span>
                <span className="partner-detail-value">
                  {partner?.contact_number
                    ? `+65 ${partner.contact_number}`
                    : "Not provided"}
                </span>
              </div>
            </div>
            <div className="partner-detail-item">
              <UserOutlined aria-hidden="true" />
              <div>
                <span className="partner-detail-label">Email</span>
                <span className="partner-detail-value">
                  {partner?.email || "Not provided"}
                </span>
              </div>
            </div>
            {safeWebsite && (
              <div className="partner-detail-item">
                <GlobalOutlined aria-hidden="true" />
                <div>
                  <span className="partner-detail-label">Website</span>
                  <a
                    href={safeWebsite}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="website-link"
                  >
                    Visit website
                  </a>
                </div>
              </div>
            )}
            <div className="partner-detail-item">
              <TagOutlined aria-hidden="true" />
              <div>
                <span className="partner-detail-label">Categories</span>
                <div className="categories-list">
                  {partner?.categories?.map((cat, idx) => (
                    <Tag
                      key={idx}
                      color={getCategoryColor(cat)}
                      className="category-tag"
                    >
                      {cat}
                    </Tag>
                  )) || <Text type="secondary">No categories</Text>}
                </div>
              </div>
            </div>
            <div className="partner-detail-item">
              <CalendarOutlined aria-hidden="true" />
              <div>
                <span className="partner-detail-label">Partner since</span>
                <span className="partner-detail-value">
                  {formatDate(partner?.created_at)}
                </span>
              </div>
            </div>
          </div>
        </div>
      ),
    },
    {
      key: "outlets",
      label: (
        <span>
          <EnvironmentOutlined /> Outlets ({outlets.length})
        </span>
      ),
      children: (
        <div className="partner-outlets-section">
          {outlets.length === 0 ? (
            <Empty
              description="No locations with available classes"
              image={<EnvironmentOutlined className="empty-icon" />}
            />
          ) : (
            <div className="partner-outlets-grid">
              {outlets.map((outlet) => {
                const images = parseArray(outlet.images);
                return (
                  <Card key={outlet.outlet_id} className="partner-outlet-card">
                    <div className="partner-outlet-media">
                      {images.length > 0 ? (
                        <Image
                          src={images[0]}
                          alt={outlet.outlet_name || "Outlet"}
                          preview={{ mask: "View photo" }}
                        />
                      ) : (
                        <div className="partner-outlet-placeholder">
                          <ShopOutlined />
                        </div>
                      )}
                    </div>
                    <div className="partner-outlet-content">
                      <div className="partner-outlet-heading">
                        <Title level={4}>
                          {outlet.outlet_name || "Outlet"}
                        </Title>
                        <Tag className="partner-outlet-class-count">
                          {outlet.available_class_count}{" "}
                          {outlet.available_class_count === 1 ? "class" : "classes"}
                        </Tag>
                      </div>
                      <Text className="partner-outlet-address">
                        <EnvironmentOutlined /> {getOutletAddress(outlet.address)}
                      </Text>
                      {outlet.nearest_mrt && (
                        <Tag className="partner-outlet-mrt">
                          {outlet.nearest_mrt} MRT
                        </Tag>
                      )}
                      {outlet.description && (
                        <Paragraph ellipsis={{ rows: 2 }}>
                          {outlet.description}
                        </Paragraph>
                      )}
                    </div>
                  </Card>
                );
              })}
            </div>
          )}
        </div>
      ),
    },
    {
      key: "classes",
      label: (
        <span>
          <BookOutlined /> Classes ({listings.length})
        </span>
      ),
      children: (
        <div className="partner-classes-section">
          {listings.length === 0 ? (
            <Empty
              description="No classes available at the moment"
              image={<BookOutlined className="empty-icon" />}
            />
          ) : (
            <List
              grid={{
                gutter: [24, 24],
                xs: 1,
                sm: 2,
                md: 2,
                lg: 3,
                xl: 3,
                xxl: 4,
              }}
              dataSource={listings}
              renderItem={(listing) => (
                <List.Item>
                  <Card
                    hoverable
                    className="listing-card"
                    onClick={() => navigate(`/class/${listing?.listing_id}`)}
                    cover={
                      <div className="listing-image-wrapper">
                        {getListingImage(listing) ? (
                          <img
                            src={getListingImage(listing) || undefined}
                            alt={listing?.listing_title}
                            className="listing-image"
                          />
                        ) : (
                          <div className="listing-image-placeholder">
                            <BookOutlined />
                          </div>
                        )}
                        {listing?.credit && (
                          <div className="listing-credit-badge">
                            {listing.credit} credits
                          </div>
                        )}
                      </div>
                    }
                  >
                    <Card.Meta
                      title={
                        <Text className="listing-title" ellipsis>
                          {listing?.listing_title}
                        </Text>
                      }
                      description={
                        <Space direction="vertical" size={4}>
                          {(listing.rating ?? 0) > 0 && (
                            <div className="listing-rating">
                              <Rate
                                disabled
                                defaultValue={listing.rating}
                                className="listing-rate"
                              />
                              <Text type="secondary">({listing.rating})</Text>
                            </div>
                          )}
                          <div className="listing-tags">
                            {sortAgeGroupNames(getAgeGroups(listing))
                              .slice(0, 2)
                              .map((age, idx) => (
                                <Tag key={idx} className="age-tag">
                                  {age}
                                </Tag>
                              ))}
                          </div>
                        </Space>
                      }
                    />
                  </Card>
                </List.Item>
              )}
            />
          )}
        </div>
      ),
    },
    {
      key: "reviews",
      label: (
        <span>
          <StarOutlined /> Reviews ({reviews.length})
        </span>
      ),
      children: (
        <div className="partner-reviews-section">
          {reviews.length === 0 ? (
            <Empty
              description="No reviews yet"
              image={<StarOutlined className="empty-icon" />}
            />
          ) : (
            <List
              dataSource={reviews}
              renderItem={(review) => (
                <List.Item className="review-item">
                  <Card className="review-card" bordered={false}>
                    <div className="review-header">
                      <Avatar
                        icon={<UserOutlined />}
                        className="review-avatar"
                      />
                      <div className="review-meta">
                        <Rate
                          disabled
                          defaultValue={review?.rating}
                          className="review-rate"
                        />
                        <Text type="secondary" className="review-date">
                          {formatDate(review?.created_at)}
                        </Text>
                      </div>
                    </div>
                    <Paragraph className="review-comment">
                      {review?.comment}
                    </Paragraph>
                  </Card>
                </List.Item>
              )}
            />
          )}
        </div>
      ),
    },
  ];

  if (loading) {
    return (
      <div className="partner-page">
        <div className="partner-loading">
          <Spin size="large" />
          <Text>Loading partner details...</Text>
        </div>
      </div>
    );
  }

  return (
    <div className="partner-page">
      <div className="partner-page-inner">
        {/* Partner Header */}
        <div className="partner-header">
          <Avatar
            size={120}
            src={partner?.picture}
            icon={<ShopOutlined />}
            className="partner-avatar"
          />
          <div className="partner-header-info">
            <Title level={2} className="partner-name">
              {partner?.partner_name}
              {partner?.is_singpass_business_verified && (
                <span
                  className="partner-verified-badge"
                  title="This partner account has been verified with Singpass"
                >
                  <SafetyCertificateFilled aria-hidden="true" />
                  Verified partner
                </span>
              )}
            </Title>
            <div className="partner-header-meta">
              {averageRating > 0 ? (
                <div className="partner-rating">
                  <Rate disabled allowHalf value={averageRating} />
                  <Text className="rating-text">
                    {averageRating} ({reviews.length} reviews)
                  </Text>
                </div>
              ) : null}
              <div className="partner-stats">
                <Tag color="blue" className="stat-tag">
                  <BookOutlined /> {listings.length} Classes
                </Tag>
              </div>
            </div>
          </div>
          {safeWebsite ? (
            <Button
              type="primary"
              icon={<GlobalOutlined />}
              href={safeWebsite}
              target="_blank"
              className="visit-website-btn"
            >
              Visit Website
            </Button>
          ) : null}
        </div>

        {/* Tabs Section */}
        <Card className="partner-tabs-card" bordered={false}>
          <Tabs defaultActiveKey="about" items={tabItems} size="large" />
        </Card>
      </div>
    </div>
  );
};

export default Partner;
