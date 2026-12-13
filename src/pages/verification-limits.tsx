import { Text, VStack } from "@chakra-ui/react";
import { widePage } from "AppPage";
import getI18nProps from "components/getI18nProps";
import Loader from "components/Loader";
import PageBreadcrumb from "components/PageBreadcrumb";
import T from "components/T";
import VerificationLimitsAdmin from "components/VerificationLimitsAdmin";
import { useEffect, useState } from "react";
import { isPermitted } from "shared/Role";
import {
  VerificationLimitMutationInput,
  verificationLimitAdminRoles,
} from "shared/VerificationCodeLimits";
import { componentSpacing } from "theme/metrics";
import trpc, { trpcNext } from "trpc";
import { useMyRoles } from "useMe";

const VerificationLimitsPage = widePage(() => {
  const myRoles = useMyRoles();
  const permitted = isPermitted(myRoles, verificationLimitAdminRoles);

  const [userSearchQuery, setUserSearchQuery] = useState("");
  const [debouncedQuery, setDebouncedQuery] = useState("");

  useEffect(() => {
    const timer = setTimeout(() => {
      setDebouncedQuery(userSearchQuery.trim());
    }, 250);
    return () => clearTimeout(timer);
  }, [userSearchQuery]);

  const { data, isFetching, refetch } =
    trpcNext.verificationLimits.getDashboard.useQuery(undefined, {
      enabled: permitted,
      refetchInterval: 30000,
    });

  const { data: searchedUsers } =
    trpcNext.verificationLimits.searchUsers.useQuery(
      { query: debouncedQuery },
      { enabled: permitted && debouncedQuery.length > 0 },
    );

  if (!permitted) {
    return (
      <VStack align="start" spacing={componentSpacing}>
        <PageBreadcrumb current="验证码配额" />
        <Text color="gray.600">
          <T>您没有权限访问此页面。</T>
        </Text>
      </VStack>
    );
  }

  if (!data) {
    return <Loader />;
  }

  const handleLift = async (input: VerificationLimitMutationInput) => {
    await trpc.verificationLimits.lift.mutate(input);
    await refetch();
  };

  const handleRestore = async (input: VerificationLimitMutationInput) => {
    await trpc.verificationLimits.restore.mutate(input);
    await refetch();
  };

  return (
    <VerificationLimitsAdmin
      dashboard={data}
      searchedUsers={debouncedQuery.length > 0 ? (searchedUsers ?? []) : []}
      userSearchQuery={userSearchQuery}
      onUserSearchQueryChange={setUserSearchQuery}
      isRefreshing={isFetching}
      onRefresh={() => void refetch()}
      onLift={handleLift}
      onRestore={handleRestore}
    />
  );
}, "验证码配额");

export default VerificationLimitsPage;
export const getStaticProps = getI18nProps;
